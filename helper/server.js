const express = require('express');
const cors    = require('cors');
const fs      = require('fs');
const path    = require('path');
const { spawn } = require('child_process');

const app = express();
const WIKI_DIR = '/Users/akash/Desktop/All/Akash Wiki/YouTube';

app.use(cors());
app.use(express.json({ limit: '8mb' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

const decodeEntities = s => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Pick best caption track: prefer manual English, then manual any, then ASR English, then first.
function pickBestTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const isEn = t => (t.languageCode || '').toLowerCase().startsWith('en');
  const isAsr = t => t.kind === 'asr';
  return tracks.find(t => isEn(t) && !isAsr(t))
      || tracks.find(t => !isAsr(t))
      || tracks.find(t => isEn(t))
      || tracks[0];
}

async function getTracksViaInnerTube(videoId, clientName, clientVersion, userAgent) {
  try {
    const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
        'X-Youtube-Client-Name': clientName === 'WEB' ? '1' : clientName === 'ANDROID' ? '3' : '5',
        'X-Youtube-Client-Version': clientVersion,
      },
      body: JSON.stringify({
        context: { client: { clientName, clientVersion, hl: 'en', gl: 'US' } },
        videoId,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || null;
  } catch {
    return null;
  }
}

async function getTracksViaWatchPage(videoId) {
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    // Look for ytInitialPlayerResponse JSON blob
    const m = html.match(/ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\})\s*;/);
    if (!m) return null;
    // Brace-balance parse
    let depth = 0, end = -1;
    for (let i = 0; i < m[1].length; i++) {
      if (m[1][i] === '{') depth++;
      else if (m[1][i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) return null;
    const parsed = JSON.parse(m[1].slice(0, end));
    return parsed?.captions?.playerCaptionsTracklistRenderer?.captionTracks || null;
  } catch {
    return null;
  }
}

function formatTimestamp(ms) {
  const mins = String(Math.floor(ms / 60000)).padStart(2, '0');
  const secs = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  return `${mins}:${secs}`;
}

// json3 format — most reliable when available
function parseJson3(text) {
  const data = JSON.parse(text);
  if (!Array.isArray(data.events)) return '';
  const lines = [];
  for (const ev of data.events) {
    if (!ev.segs) continue;
    const line = ev.segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
    if (!line) continue;
    lines.push(`[${formatTimestamp(ev.tStartMs || 0)}] ${line}`);
  }
  return lines.join('\n');
}

// srv3 XML — <timedtext><body><p t="ms" d="ms">...</p></body></timedtext>
function parseSrv3(xml) {
  const lines = [];
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = pRe.exec(xml)) !== null) {
    const tMatch = m[1].match(/\bt="(\d+)"/);
    if (!tMatch) continue;
    const ms = parseInt(tMatch[1], 10);
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    if (text) lines.push(`[${formatTimestamp(ms)}] ${text}`);
  }
  return lines.join('\n');
}

// srv1 — <transcript><text start="sec" dur="sec">...</text></transcript>
function parseSrv1(xml) {
  const lines = [];
  const re = /<text\s+start="([^"]*)"[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const ms = Math.floor(parseFloat(m[1]) * 1000);
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    if (text) lines.push(`[${formatTimestamp(ms)}] ${text}`);
  }
  return lines.join('\n');
}

// vtt — block-separated format
function parseVtt(vtt) {
  const lines = [];
  const blocks = vtt.split(/\n\n+/);
  for (const block of blocks) {
    const m = block.match(/(\d{1,2}):(\d{2}):(\d{2})[.,]\d+\s*-->/);
    if (!m) continue;
    const h = parseInt(m[1], 10), min = parseInt(m[2], 10), s = parseInt(m[3], 10);
    const totalMs = (h * 3600 + min * 60 + s) * 1000;
    const content = block.split('\n').slice(block.indexOf('-->') >= 0 ? 1 : 2)
      .join(' ').replace(/<[^>]+>/g, '').trim();
    if (content) lines.push(`[${formatTimestamp(totalMs)}] ${content}`);
  }
  return lines.join('\n');
}

function withFmt(baseUrl, fmt) {
  const u = new URL(baseUrl);
  u.searchParams.set('fmt', fmt);
  return u.toString();
}

async function fetchFormat(baseUrl, fmt) {
  const res = await fetch(withFmt(baseUrl, fmt), { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) return null;
  return res.text();
}

async function fetchRaw(url) {
  const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA } });
  if (!res.ok) return null;
  return res.text();
}

async function fetchTranscriptContent(baseUrl) {
  const errors = [];
  const parsers = [
    ['json3', parseJson3],
    ['srv3',  parseSrv3],
    ['srv1',  parseSrv1],
    ['vtt',   parseVtt],
  ];

  // Step 1: fetch baseUrl as-is (signed URL, YouTube's default format), try all parsers
  try {
    const text = await fetchRaw(baseUrl);
    if (text) {
      for (const [name, parse] of parsers) {
        try {
          const out = parse(text);
          if (out) return out;
        } catch { /* wrong format for this parser */ }
      }
      errors.push(`baseUrl raw (${text.length} chars, sample: ${JSON.stringify(text.slice(0, 200))}): no parser matched`);
    } else {
      errors.push('baseUrl raw: HTTP error or empty');
    }
  } catch (e) {
    errors.push(`baseUrl raw: ${e.message}`);
  }

  // Step 2: try adding each fmt param as a fallback (may fail signature check, but worth trying)
  for (const [name, parse] of parsers) {
    try {
      const text = await fetchFormat(baseUrl, name);
      if (!text) { errors.push(`fmt=${name}: empty`); continue; }
      const out = parse(text);
      if (out) return out;
      errors.push(`fmt=${name}: parser returned empty`);
    } catch (e) {
      errors.push(`fmt=${name}: ${e.message}`);
    }
  }

  throw new Error(`Could not parse captions. Diagnostics: ${errors.join(' | ')}`);
}

// Primary transcript path: yt-dlp. Handles all the signature/POT/anti-bot complexity.
async function fetchViaYtDlp(videoId) {
  const tempDir = `/tmp/ytsum_${videoId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  fs.mkdirSync(tempDir, { recursive: true });

  try {
    await new Promise((resolve, reject) => {
      const args = [
        '--skip-download',
        '--write-auto-subs',
        '--write-subs',
        '--sub-langs', 'en-orig,en',
        '--sub-format', 'json3',
        '--no-warnings',
        '--quiet',
        '-o', path.join(tempDir, '%(id)s'),
        `https://www.youtube.com/watch?v=${videoId}`,
      ];
      const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', d => { stderr += d.toString('utf8'); });
      const timeout = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error('yt-dlp timed out after 60s'));
      }, 60_000);
      proc.on('error', err => {
        clearTimeout(timeout);
        reject(new Error(`Failed to spawn yt-dlp: ${err.message}. Install with: brew install yt-dlp`));
      });
      proc.on('close', code => {
        clearTimeout(timeout);
        if (code !== 0) return reject(new Error(stderr.slice(-500).trim() || `yt-dlp exited with code ${code}`));
        resolve();
      });
    });

    const files = fs.readdirSync(tempDir).filter(f => f.endsWith('.json3'));
    if (!files.length) throw new Error('yt-dlp completed but created no subtitle files (video likely has no captions)');

    // Prefer manual over auto-generated: en.json3 > en-*.json3 (orig, etc.) > any
    const pickOrder = [/^[^.]+\.en\.json3$/, /^[^.]+\.en-[a-z]+\.json3$/, /\.json3$/];
    let chosen = null;
    for (const re of pickOrder) {
      chosen = files.find(f => re.test(f));
      if (chosen) break;
    }

    const content = fs.readFileSync(path.join(tempDir, chosen), 'utf8');
    return parseJson3(content);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

async function fetchTranscript(videoId) {
  // 1. yt-dlp (primary — most robust)
  try {
    const transcript = await fetchViaYtDlp(videoId);
    if (transcript) return transcript;
  } catch (ytdlpErr) {
    // Fall through to legacy path
    console.error(`yt-dlp path failed: ${ytdlpErr.message}`);

    // 2. Legacy fallback — InnerTube + watch page
    const attempts = [
      () => getTracksViaInnerTube(videoId, 'WEB',     '2.20240726.00.00', BROWSER_UA),
      () => getTracksViaInnerTube(videoId, 'IOS',     '19.29.1', 'com.google.ios.youtube/19.29.1 (iPhone14,3; U; CPU iOS 17_5 like Mac OS X)'),
      () => getTracksViaInnerTube(videoId, 'ANDROID', '19.29.37', 'com.google.android.youtube/19.29.37 (Linux; U; Android 14)'),
      () => getTracksViaWatchPage(videoId),
    ];
    let tracks = null;
    for (const attempt of attempts) {
      tracks = await attempt();
      if (tracks?.length) break;
    }
    if (tracks?.length) {
      try {
        const track = pickBestTrack(tracks);
        const transcript = await fetchTranscriptContent(track.baseUrl);
        if (transcript) return transcript;
      } catch (e) {
        throw new Error(`yt-dlp failed (${ytdlpErr.message}), and fallback parsing also failed: ${e.message}`);
      }
    }
    throw new Error(`yt-dlp failed (${ytdlpErr.message}), and no captions found via fallback sources either. Video likely has no captions.`);
  }

  throw new Error('yt-dlp returned an empty transcript (parseable but no content).');
}

app.get('/api/transcript-fallback', async (req, res) => {
  const { videoId } = req.query;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  try {
    const transcript = await fetchTranscript(videoId);
    res.json({ transcript });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/save-to-wiki', (req, res) => {
  const { filename, markdown } = req.body;
  if (!filename || !markdown) return res.status(400).json({ error: 'filename and markdown required' });
  if (!/^\d{4}-\d{2}-\d{2} - .+\.md$/.test(filename)) return res.status(400).json({ error: 'Invalid filename format' });
  if (filename.includes('..') || filename.includes('/')) return res.status(400).json({ error: 'Invalid filename' });

  fs.mkdirSync(WIKI_DIR, { recursive: true });
  const filePath = path.join(WIKI_DIR, filename);
  fs.writeFileSync(filePath, markdown, 'utf8');
  res.json({ path: filePath, bytes: Buffer.byteLength(markdown, 'utf8') });
});

// ── Claude via Max plan (uses the `claude` CLI, no API key needed) ──────────
function callClaudeCLI({ system, prompt, model = 'sonnet' }) {
  return new Promise((resolve, reject) => {
    const args = ['-p'];
    if (model) args.push('--model', model);

    const fullPrompt = system ? `${system}\n\n---\n\n${prompt}` : prompt;

    const proc = spawn('claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let stdout = '';
    let stderr = '';
    const TIMEOUT_MS = 600_000;
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Claude CLI timed out after ${TIMEOUT_MS / 1000}s`));
    }, TIMEOUT_MS);

    proc.stdout.on('data', d => { stdout += d.toString('utf8'); });
    proc.stderr.on('data', d => { stderr += d.toString('utf8'); });

    proc.on('error', err => {
      clearTimeout(timeout);
      reject(new Error(`Failed to spawn claude CLI: ${err.message}. Is Claude Code installed on PATH?`));
    });

    proc.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) {
        return reject(new Error(stderr.trim() || `claude exited with code ${code}`));
      }
      resolve(stdout.trim());
    });

    proc.stdin.on('error', () => { /* broken pipe on early exit — handled by close */ });
    proc.stdin.write(fullPrompt);
    proc.stdin.end();
  });
}

app.post('/api/claude-chat', async (req, res) => {
  const { system, prompt, model } = req.body;
  if (!prompt) return res.status(400).json({ error: 'prompt required' });
  try {
    const content = await callClaudeCLI({ system, prompt, model });
    res.json({ content });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = 3001;
app.listen(PORT, '127.0.0.1', () => console.log(`Helper running on http://127.0.0.1:${PORT}`));
