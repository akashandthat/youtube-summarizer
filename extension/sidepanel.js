const GROQ_MODEL        = 'llama-3.3-70b-versatile';
const GROQ_BASE         = 'https://api.groq.com/openai/v1';
const OLLAMA_BASE       = 'http://localhost:11434';
const HELPER_BASE       = 'http://localhost:3001';

const CHUNK_SIZE_CHARS  = 18000;  // ~4.5k tokens per chunk, safely under 12k TPM
const PACE_DELAY_SEC    = 40;     // 40s between LLM calls to respect TPM
const PROMPT_VERSION    = 2;      // bump when prompts change — invalidates cached chunk/synth outputs

let state = {
  videoId: null,
  title: null,
  channel: null,
  duration: null,
  url: null,
  transcript: null,
  classification: null,
  chunkSummaries: null,
  standard: null,
  detailed: null,
  activeDetail: 'standard',
  activeTab: 'takeaways',
};

// ── DOM refs ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const videoInfo    = $('videoInfo');
const videoTitle   = $('videoTitle');
const videoMeta    = $('videoMeta');
const stateIdle    = $('stateIdle');
const stateLoad    = $('stateLoading');
const stateResult  = $('stateResult');
const stateError   = $('stateError');
const loadingMsg   = $('loadingMsg');
const errorMsg     = $('errorMsg');
const tabTakeaways = $('tabTakeaways');
const tabSections  = $('tabSections');
const saveStatus   = $('saveStatus');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function showState(name) {
  [stateIdle, stateLoad, stateResult, stateError].forEach(el => el.classList.add('hidden'));
  $('state' + name).classList.remove('hidden');
}

// ── Simple markdown → HTML ────────────────────────────────────────────────────
function md(text) {
  return text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/^### (.+)$/gm, '<h3>$1</h3>')
    .replace(/^## (.+)$/gm, '<h2>$1</h2>')
    .replace(/^# (.+)$/gm, '<h2>$1</h2>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/^- (.+)$/gm, '<li>$1</li>')
    .replace(/(<li>.*<\/li>)/gs, m => `<ul>${m}</ul>`)
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/^(?!<[hup])(.+)$/gm, '<p>$1</p>');
}

// ── Parse the tabs out of final markdown ──────────────────────────────────────
function parseSummary(markdown) {
  const context   = markdown.match(/## Context\n([\s\S]*?)(?=\n## |\n---|\s*$)/);
  const takeaways = markdown.match(/## Overall Takeaways\n([\s\S]*?)(?=\n## |\n---|\s*$)/);
  const sections  = markdown.match(/## Section-by-Section\n([\s\S]*?)(?=\n## Open Questions|\n---|\s*$)/);
  const open      = markdown.match(/## Open Questions \/ Further Reading\n([\s\S]*?)(?=\n---|\s*$)/);

  const takeawaysTab = [
    context   ? `## Context\n${context[1].trim()}`     : '',
    takeaways ? `## Overall Takeaways\n${takeaways[1].trim()}` : markdown,
  ].filter(Boolean).join('\n\n');

  const sectionsTab = [
    sections ? sections[1].trim() : '',
    open     ? `## Open Questions / Further Reading\n${open[1].trim()}` : '',
  ].filter(Boolean).join('\n\n');

  return { takeawaysTab, sectionsTab };
}

function renderSummary() {
  const raw = state.activeDetail === 'detailed' ? state.detailed : state.standard;
  if (!raw) return;
  const { takeawaysTab, sectionsTab } = parseSummary(raw);
  tabTakeaways.innerHTML = md(takeawaysTab);
  tabSections.innerHTML  = md(sectionsTab);
}

// ── Tab switching ─────────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    btn.classList.add('active');
    state.activeTab = btn.dataset.tab;
    tabTakeaways.classList.toggle('hidden', state.activeTab !== 'takeaways');
    tabSections.classList.toggle('hidden',  state.activeTab !== 'sections');
  });
});

// ── Generic LLM call — routes to Groq or Ollama based on settings ─────────────
async function callGroq(prompt, { maxTokens, system, temperature }) {
  const { groqApiKey } = await chrome.storage.local.get('groqApiKey');
  if (!groqApiKey) throw new Error('No Groq API key set. Open Settings (gear icon) to add it.');

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  const res = await fetch(`${GROQ_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqApiKey}` },
    body: JSON.stringify({ model: GROQ_MODEL, temperature, max_tokens: maxTokens, messages }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || `Groq error ${res.status}`;
    if (/tokens per day/i.test(msg)) {
      throw new Error(`Groq daily free-tier limit reached (100k tokens/day).\n\nOpen Settings (gear icon) and switch Provider to "Local Ollama" to keep going without limits.\n\nOriginal error: ${msg}`);
    }
    throw new Error(msg);
  }

  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

async function callOllama(prompt, { maxTokens, system, temperature }) {
  const { ollamaModel = 'qwen3:14b' } = await chrome.storage.local.get('ollamaModel');

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });

  const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ollamaModel,
      stream: false,
      options: { temperature, num_predict: maxTokens },
      messages,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error || `Ollama error ${res.status}. Is Ollama running? Open Terminal and run: ollama serve`);
  }

  const data = await res.json();
  return data.message?.content || '';
}

async function callClaude(prompt, { system }) {
  const { claudeModel = 'sonnet' } = await chrome.storage.local.get('claudeModel');
  const res = await fetch(`${HELPER_BASE}/api/claude-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ system, prompt, model: claudeModel }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error || `Claude error ${res.status}`;
    if (/spawn claude/i.test(msg) || /ENOENT/i.test(msg)) {
      throw new Error('Claude CLI not found. Install Claude Code and make sure `claude` is on your PATH.');
    }
    if (/failed to connect/i.test(msg) || res.status === 0) {
      throw new Error('Helper server not reachable on localhost:3001. Start it: cd helper && npm start');
    }
    throw new Error(msg);
  }

  const data = await res.json();
  return data.content || '';
}

async function callLLM(prompt, opts = {}) {
  const { provider = 'claude' } = await chrome.storage.local.get('provider');
  const params = {
    maxTokens:   opts.maxTokens ?? 2200,
    system:      opts.system ?? null,
    temperature: opts.temperature ?? 0.2,
  };
  if (provider === 'ollama') return callOllama(prompt, params);
  if (provider === 'claude') return callClaude(prompt, params);
  return callGroq(prompt, params);
}

async function getProvider() {
  const { provider = 'claude' } = await chrome.storage.local.get('provider');
  return provider;
}

// ── 1. Classify video type + extract metadata ─────────────────────────────────
async function classifyVideo() {
  const t = state.transcript;
  const head = t.slice(0, 4000);
  const tail = t.length > 8000 ? '\n\n[... middle omitted ...]\n\n' + t.slice(-2000) : '';
  const sample = head + tail;

  const prompt = `Analyze this YouTube video transcript excerpt and extract metadata.

Video title on YouTube: "${state.title}"
Channel: "${state.channel}"
Duration: ${state.duration}

Transcript excerpt (beginning + end):
${sample}

Return ONLY valid JSON (no other text, no code fences) in this exact format:
{
  "type": "lecture" | "tutorial" | "interview" | "business" | "generic",
  "speaker": "primary speaker's full name + notable affiliations (e.g. 'Swami Sarvapriyananda, Vedanta Society of NY, Ramakrishna Order'), or 'unknown'",
  "domain": "2-4 word subject area (e.g. 'Advaita Vedanta philosophy', 'Next.js authentication', 'SaaS pricing strategy')",
  "title_cleaned": "clean, descriptive title with no channel branding",
  "tags": ["tag1", "tag2", "tag3", "tag4"]
}

Type definitions:
- "lecture": academic or philosophical talk, single speaker teaching a subject
- "tutorial": step-by-step how-to, technical walkthrough
- "interview": two or more people in conversation
- "business": strategy, marketing, growth, or business case content
- "generic": none of the above fits well`;

  const response = await callLLM(prompt, { maxTokens: 500, temperature: 0.1 });
  try {
    const match = response.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match[0]);
    return {
      type:          parsed.type || 'generic',
      speaker:       parsed.speaker || state.channel || 'unknown',
      domain:        parsed.domain || 'unknown',
      title_cleaned: parsed.title_cleaned || state.title,
      tags:          Array.isArray(parsed.tags) ? parsed.tags : ['youtube'],
    };
  } catch {
    return {
      type: 'generic',
      speaker: state.channel || 'unknown',
      domain: 'unknown',
      title_cleaned: state.title,
      tags: ['youtube'],
    };
  }
}

// ── 2. Type-specific extraction schemas ───────────────────────────────────────
const TYPE_SCHEMAS = {
  lecture: {
    description: 'philosophical or academic lecture by one speaker',
    singleSpeaker: true,
    chunk_instruction: `You are summarizing a section of a single-speaker lecture. Write in DECLARATIVE form — state the content directly. Do NOT write "the speaker says X" or "the speaker explains Y". Instead: state X or Y as the teaching itself.

Extract faithfully:
- The main thesis/claim of this section, stated directly
- The reasoning chain — arguments and logic, stated as claims
- Examples, analogies, and stories (preserve verbatim where meaningful, in quotes)
- Technical terms with their ACTUAL definitions (not just the term's name)
- Counter-positions addressed and the responses to them
- Load-bearing direct quotes (verbatim, in quotes)`,
    synthesis_sections: `### [MM:SS] <content-descriptive section title, not "introduction" or "direct quote">
**Thesis:** <the claim itself, declarative>
**Reasoning:** <the logical chain, declarative>
**Examples & quotes:** <illustrations; verbatim quotes in " ">
**Key terms:** <term — actual definition; not just a list of term names>
**Counter-positions:** <objection — response; only if present>`
  },
  tutorial: {
    description: 'step-by-step how-to or technical walkthrough',
    singleSpeaker: true,
    chunk_instruction: `You are summarizing a section of a single-speaker tutorial. Write in DECLARATIVE / imperative form. Do NOT write "the speaker demonstrates X" — write the instruction itself: "Run X" or "X must be done because…".

Extract faithfully:
- Prerequisites and context
- Each step in order, as imperatives
- Commands, code snippets, file paths, URLs, tool names (verbatim, in code formatting)
- Gotchas, common mistakes, warnings
- The rationale — why each step is done`,
    synthesis_sections: `### [MM:SS] <section title>
**Goal:** <what this section accomplishes>
**Prerequisites:** <what you need before starting>
**Steps:**
1. <step — verbatim commands/code if given>
2. ...
**Gotchas:** <warnings and common errors>
**Why this works:** <the rationale>`
  },
  interview: {
    description: 'conversation between two or more people',
    singleSpeaker: false,
    chunk_instruction: `You are summarizing a section of an interview or podcast. Extract faithfully:
- Who said what — attribute statements to specific named speakers
- Questions asked (who asked, what they asked)
- Direct quotes that are memorable or load-bearing (verbatim, in quotes)
- Points of agreement and disagreement
- Concrete stories, recommendations, or experiences shared`,
    synthesis_sections: `### [MM:SS] <topic>
**Question:** <if a question framed the section>
**Key exchange:** <who said what, with attribution>
**Notable quotes:** <verbatim, with speaker attribution>
**Disagreements / tension:** <if any>
**Recommendations:** <concrete advice or resources>`
  },
  business: {
    description: 'business, marketing, or strategy content',
    singleSpeaker: true,
    chunk_instruction: `You are summarizing a section of a business/marketing video. Write in DECLARATIVE form — state the ideas, frameworks, and tactics directly rather than attributing them to "the speaker".

Extract faithfully:
- Frameworks, models, or mental models introduced
- Specific metrics, numbers, percentages, growth rates, ROI claims
- Case studies — include real company/campaign names
- Tactics, tools, or playbooks recommended
- Action items the viewer should take`,
    synthesis_sections: `### [MM:SS] <section title>
**Framework / core idea:** <what's being taught>
**Metrics cited:** <specific numbers with source/context>
**Case studies:** <real examples with names>
**Tactics:** <concrete methods>
**Action items:** <what the viewer should do>`
  },
  generic: {
    description: 'general video content',
    singleSpeaker: false,
    chunk_instruction: `Summarize this section faithfully. Preserve specific facts, numbers, names, quotes, and examples. Capture main points and any notable details.`,
    synthesis_sections: `### [MM:SS] <section title>
**Key points:** ...
**Examples:** ...
**Considerations / caveats:** ...`
  },
};

// ── 3. Chunk transcript on line boundaries ────────────────────────────────────
function chunkTranscript(transcript) {
  if (transcript.length <= CHUNK_SIZE_CHARS) return [transcript];
  const lines = transcript.split('\n').filter(Boolean);
  const chunks = [];
  let cur = '';
  for (const line of lines) {
    if (cur.length + line.length + 1 > CHUNK_SIZE_CHARS && cur) {
      chunks.push(cur);
      cur = line + '\n';
    } else {
      cur += line + '\n';
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ── 4. Summarize chunks sequentially with pacing ──────────────────────────────
async function summarizeChunks(chunks, classification) {
  const schema = TYPE_SCHEMAS[classification.type] || TYPE_SCHEMAS.generic;
  const provider = await getProvider();
  const needsPacing = provider === 'groq';
  const summaries = [];

  for (let i = 0; i < chunks.length; i++) {
    loadingMsg.textContent = chunks.length > 1
      ? `Summarizing part ${i + 1} of ${chunks.length}…`
      : 'Summarizing…';

    const prompt = `${schema.chunk_instruction}

Video type: ${classification.type}
Speaker: ${classification.speaker}
Domain: ${classification.domain}

Transcript section (timestamps [MM:SS] preserved):
${chunks[i]}

Output a faithful, structured summary of THIS SECTION ONLY in markdown. Preserve timestamps. Use sub-headings at topic shifts. No preamble, no conclusion, no meta-commentary.`;

    const summary = await callLLM(prompt, {
      maxTokens: 1400,
      system: 'You produce precise, faithful summaries of video transcript sections. Never invent content. Preserve quotes, numbers, names, examples verbatim.',
      temperature: 0.2,
    });
    summaries.push(summary);

    if (i < chunks.length - 1 && needsPacing) {
      for (let s = PACE_DELAY_SEC; s > 0; s--) {
        loadingMsg.textContent = `Part ${i + 1}/${chunks.length} done. Pausing ${s}s for rate limit…`;
        await sleep(1000);
      }
    }
  }

  return summaries;
}

// ── 5. Synthesize final structured summary ────────────────────────────────────
function yamlEscape(s) {
  if (s == null) return '';
  const str = String(s).replace(/"/g, '\\"');
  return /[:#\[\]{}&*!|>'"%@`,]/.test(str) ? `"${str}"` : str;
}

function buildFrontmatter(classification, detailed) {
  const today = new Date().toISOString().slice(0, 10);
  const tags  = (classification.tags && classification.tags.length ? classification.tags : ['youtube']);
  const tagList = tags.map(t => yamlEscape(t)).join(', ');

  return `---
title: ${yamlEscape(state.title)}
source: ${state.url}
channel: ${yamlEscape(state.channel)}
speaker: ${yamlEscape(classification.speaker)}
duration: ${yamlEscape(state.duration)}
date_summarized: ${today}
video_type: ${classification.type}
domain: ${yamlEscape(classification.domain)}
detail_level: ${detailed ? 'detailed' : 'standard'}
tags: [${tagList}]
---`;
}

async function synthesize(chunkSummaries, classification, detailed) {
  const schema = TYPE_SCHEMAS[classification.type] || TYPE_SCHEMAS.generic;

  const combined = chunkSummaries
    .map((s, i) => `### Source summary ${i + 1} of ${chunkSummaries.length}\n${s}`)
    .join('\n\n');

  const takeawayCount = detailed ? '10-15' : '6-10';
  const sectionTarget = detailed ? '12-20' : '8-15';

  const depthNote = detailed
    ? 'DETAILED MODE: preserve quotes verbatim, include all specific numbers/names/examples, fully expand considerations. Aim for ~2.5× depth of a standard summary.'
    : '';

  const declarativeNote = schema.singleSpeaker
    ? `SINGLE-SPEAKER VIDEO: Write in DECLARATIVE form in the Section-by-Section content. State claims directly. Do NOT use "the speaker says/explains/notes/argues/discusses". Exceptions: (a) the Context paragraph at the top may name the speaker; (b) attribute verbatim quotes to "${classification.speaker}" where appropriate.`
    : 'MULTI-SPEAKER: Attribute statements to named speakers where possible.';

  const prompt = `Synthesize these per-section summaries into a final unified summary of a ${schema.description}.

${depthNote}

${declarativeNote}

Metadata to use:
- Title (use this exactly for the H1): ${state.title}
- Speaker: ${classification.speaker}
- Domain: ${classification.domain}
- Channel: ${state.channel}
- Duration: ${state.duration}

Output EXACTLY this markdown structure — nothing before the H1, nothing after Open Questions, no code fences, no YAML frontmatter (frontmatter is handled separately — do NOT output it):

# ${state.title}

## Context
2-3 sentences. First sentence names the speaker with affiliations/tradition. Second covers what this video teaches at high level. Third covers the intended audience or prerequisite knowledge. Be specific — do not say "a speaker talks about a topic".

## Overall Takeaways
- ${takeawayCount} bullets. Each is a STANDALONE, SUBSTANTIVE claim — the *content* of the lesson, not a description of it. Include specific technical terms, Sanskrit/foreign vocabulary, numbers, named concepts. **Elevate memorable verbatim quotes into takeaways** (wrap in quotes). Avoid generalities like "the importance of X is emphasized".

## Section-by-Section

Follow this schema per section:
${schema.synthesis_sections}

Rules for sections:
- Target ${sectionTarget} TOTAL sections for the whole video (NOT one per source summary; MERGE short adjacent topics into single sections).
- Section titles must be CONTENT-DESCRIPTIVE (e.g. "The Mahavakya Tattvamasi", "Why Mind ≠ Self"). Never "Introduction", "Direct Quote", "Technical Term", or any format-based title.
- Use timestamps from source summaries. If you merge adjacent source sections, use the earliest timestamp.
- Each field should carry real content. If a field has nothing to say for a section, omit that field — do not write empty placeholders.
- "Key terms" must include the actual DEFINITION, not just the term name.

Obsidian wiki-links:
- For recurring domain terms (concepts, foreign vocabulary, named frameworks, philosophical traditions, proper nouns worth indexing), wrap the FIRST mention in each output section in [[double brackets]]. Example: [[Advaita Vedanta]], [[Brahman]], [[Nididhyasana]], [[Drig Drishya Viveka]]. Do not wrap common English words.

## Open Questions / Further Reading
- Questions raised but not fully answered; further resources/books/teachers referenced; adjacent concepts worth exploring. Skip if none.

---

Per-section source summaries to synthesize (do NOT quote this separator header in your output, do NOT repeat the "Source summary N of M" labels):

${combined}`;

  const body = await callLLM(prompt, {
    maxTokens: detailed ? 6000 : 4500,
    system: 'You synthesize per-section summaries into a unified, faithful, structured summary. Never invent content beyond what the source summaries say. Preserve specific quotes, numbers, names, examples. Follow the requested format exactly.',
    temperature: 0.2,
  });

  // Prepend programmatically-built frontmatter to guarantee it's always present and correct.
  return buildFrontmatter(classification, detailed) + '\n\n' + body.trim();
}

// ── Transcript fetch ──────────────────────────────────────────────────────────
async function getTranscript() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Cannot access current tab.');

  try {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSCRIPT' });
    if (result?.transcript) {
      state.videoId  = result.videoId;
      state.title    = result.title;
      state.channel  = result.channel;
      state.duration = result.duration;
      state.url      = result.url;
      state.transcript = result.transcript;
      return;
    }
  } catch (_) { /* content script not ready, try fallback */ }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const videoId = new URL(activeTab.url).searchParams.get('v');
  if (!videoId) throw new Error('Could not find a video ID in this URL.');

  loadingMsg.textContent = 'Trying fallback transcript source…';
  let res;
  try {
    res = await fetch(`${HELPER_BASE}/api/transcript-fallback?videoId=${videoId}`);
  } catch {
    throw new Error('Helper server not reachable on localhost:3001. Start it with: cd helper && npm start');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Transcript fetch failed (${res.status}).`);
  }

  state.videoId    = videoId;
  state.title      = activeTab.title?.replace(' - YouTube', '').trim() || videoId;
  state.channel    = '';
  state.duration   = '';
  state.url        = activeTab.url;
  state.transcript = data.transcript;
}

// ── Cache helpers ─────────────────────────────────────────────────────────────
async function loadCached(videoId) {
  const keys = [`sum_std_${videoId}`, `sum_det_${videoId}`, `meta_${videoId}`, `class_${videoId}`, `chunks_${videoId}`, `ver_${videoId}`];
  const cached = await chrome.storage.local.get(keys);
  if (cached[`meta_${videoId}`]) {
    const meta = cached[`meta_${videoId}`];
    state.videoId    = videoId;
    state.title      = meta.title;
    state.channel    = meta.channel;
    state.duration   = meta.duration;
    state.url        = meta.url;
    state.transcript = meta.transcript;
  }
  const versionOk = cached[`ver_${videoId}`] === PROMPT_VERSION;
  state.classification  = (versionOk && cached[`class_${videoId}`])  || null;
  state.chunkSummaries  = (versionOk && cached[`chunks_${videoId}`]) || null;
  state.standard        = (versionOk && cached[`sum_std_${videoId}`]) || null;
  state.detailed        = (versionOk && cached[`sum_det_${videoId}`]) || null;
}

async function saveCache() {
  const { videoId } = state;
  const payload = {
    [`meta_${videoId}`]: {
      title: state.title, channel: state.channel, duration: state.duration,
      url: state.url, transcript: state.transcript
    },
    [`sum_std_${videoId}`]: state.standard,
    [`ver_${videoId}`]: PROMPT_VERSION,
  };
  if (state.classification)  payload[`class_${videoId}`]  = state.classification;
  if (state.chunkSummaries)  payload[`chunks_${videoId}`] = state.chunkSummaries;
  if (state.detailed)        payload[`sum_det_${videoId}`] = state.detailed;
  await chrome.storage.local.set(payload);
}

// ── Filename helper ───────────────────────────────────────────────────────────
function buildFilename() {
  const today = new Date().toISOString().slice(0, 10);
  const title = state.title || state.videoId;
  const safe  = title.replace(/[/\\:*?"<>|]/g, '').trim().slice(0, 80);
  return `${today} - ${safe} [${state.videoId}].md`;
}

// ── Main summarize orchestrator ───────────────────────────────────────────────
async function runSummarize(detailed = false) {
  showState('Loading');
  $('detailBtn').disabled = true;
  $('saveBtn').disabled   = true;

  try {
    if (!state.transcript) {
      loadingMsg.textContent = 'Fetching transcript…';
      await getTranscript();
    }

    videoTitle.textContent = state.title || state.videoId;
    videoMeta.textContent  = [state.channel, state.duration].filter(Boolean).join(' · ');
    videoInfo.classList.remove('hidden');

    const provider = await getProvider();
    const needsPacing = provider === 'groq';
    let justCalledLLM = false;

    if (!state.classification) {
      loadingMsg.textContent = 'Classifying video type & extracting metadata…';
      state.classification = await classifyVideo();
      justCalledLLM = true;
    }

    if (!state.chunkSummaries) {
      if (justCalledLLM && needsPacing) {
        for (let s = PACE_DELAY_SEC; s > 0; s--) {
          loadingMsg.textContent = `Classified as "${state.classification.type}". Pausing ${s}s for rate limit…`;
          await sleep(1000);
        }
      }
      const chunks = chunkTranscript(state.transcript);
      if (chunks.length > 1) {
        loadingMsg.textContent = `Splitting into ${chunks.length} parts…`;
        await sleep(800);
      }
      state.chunkSummaries = await summarizeChunks(chunks, state.classification);
      justCalledLLM = true;
    }

    if (justCalledLLM && needsPacing) {
      for (let s = PACE_DELAY_SEC; s > 0; s--) {
        loadingMsg.textContent = `Source summaries ready. Pausing ${s}s before final synthesis…`;
        await sleep(1000);
      }
    }
    loadingMsg.textContent = detailed ? 'Synthesizing detailed summary…' : 'Synthesizing final summary…';
    const markdown = await synthesize(state.chunkSummaries, state.classification, detailed);

    if (detailed) {
      state.detailed = markdown;
      state.activeDetail = 'detailed';
      $('detailBtn').textContent = 'Standard detail';
    } else {
      state.standard = markdown;
      state.activeDetail = 'standard';
    }

    await saveCache();
    renderSummary();
    showState('Result');
  } catch (err) {
    errorMsg.textContent = err.message;
    showState('Error');
  } finally {
    $('detailBtn').disabled = false;
    $('saveBtn').disabled   = false;
  }
}

// ── Button wiring ─────────────────────────────────────────────────────────────
$('settingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('summarizeBtn').addEventListener('click', () => runSummarize(false));
$('retryBtn').addEventListener('click', () => runSummarize(false));

$('detailBtn').addEventListener('click', async () => {
  if (state.activeDetail === 'detailed') {
    state.activeDetail = 'standard';
    $('detailBtn').textContent = 'More detail';
    renderSummary();
    return;
  }
  if (state.detailed) {
    state.activeDetail = 'detailed';
    $('detailBtn').textContent = 'Standard detail';
    renderSummary();
    return;
  }
  await runSummarize(true);
});

$('saveBtn').addEventListener('click', async () => {
  const markdown = state.activeDetail === 'detailed' ? state.detailed : state.standard;
  if (!markdown) return;

  $('saveBtn').disabled = true;
  saveStatus.textContent = 'Saving…';

  try {
    const res = await fetch(`${HELPER_BASE}/api/save-to-wiki`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: buildFilename(), markdown }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Save failed');
    saveStatus.textContent = `Saved → ${data.path}`;
  } catch (err) {
    saveStatus.textContent = `Error: ${err.message}`;
  } finally {
    $('saveBtn').disabled = false;
  }
});

// ── On load: show cached summary if we have one ───────────────────────────────
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url?.includes('youtube.com/watch')) return;
    const videoId = new URL(tab.url).searchParams.get('v');
    if (!videoId) return;

    await loadCached(videoId);
    if (state.standard) {
      videoTitle.textContent = state.title || videoId;
      videoMeta.textContent  = [state.channel, state.duration].filter(Boolean).join(' · ');
      videoInfo.classList.remove('hidden');
      if (state.detailed) $('detailBtn').textContent = 'Standard detail';
      renderSummary();
      showState('Result');
    }
  } catch (_) { /* show idle */ }
})();
