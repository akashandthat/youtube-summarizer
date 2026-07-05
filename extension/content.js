function getVideoMeta() {
  const url = window.location.href;
  const videoId = new URLSearchParams(window.location.search).get('v');
  const title = document.querySelector('h1.ytd-watch-metadata yt-formatted-string')?.textContent?.trim()
    || document.title.replace(' - YouTube', '').trim();
  const channel = document.querySelector('ytd-channel-name yt-formatted-string a')?.textContent?.trim()
    || document.querySelector('#channel-name a')?.textContent?.trim()
    || '';
  const durationEl = document.querySelector('.ytp-time-duration');
  const duration = durationEl?.textContent?.trim() || '';
  return { url, videoId, title, channel, duration };
}

async function openTranscriptPanel() {
  // Try the "...more" / description expand button first, then look for transcript button
  const moreBtn = document.querySelector('tp-yt-paper-button#expand, ytd-text-inline-expander button');
  if (moreBtn) moreBtn.click();
  await new Promise(r => setTimeout(r, 300));

  // Look for "Show transcript" button in the kebab menu or below description
  let transcriptBtn = Array.from(document.querySelectorAll('button, ytd-button-renderer'))
    .find(el => el.textContent?.trim() === 'Show transcript');

  if (!transcriptBtn) {
    // Try the three-dot menu on the video player
    const menuBtn = document.querySelector('ytd-menu-renderer button[aria-label="More actions"]');
    if (menuBtn) {
      menuBtn.click();
      await new Promise(r => setTimeout(r, 400));
      transcriptBtn = Array.from(document.querySelectorAll('ytd-menu-service-item-renderer'))
        .find(el => el.textContent?.includes('transcript') || el.textContent?.includes('Transcript'));
    }
  }

  if (transcriptBtn) {
    transcriptBtn.click();
    await new Promise(r => setTimeout(r, 1200));
    return true;
  }
  return false;
}

async function scrapeTranscript() {
  let segments = document.querySelectorAll('ytd-transcript-segment-renderer');

  if (!segments.length) {
    await openTranscriptPanel();
    segments = document.querySelectorAll('ytd-transcript-segment-renderer');
  }

  if (!segments.length) return null;

  const lines = Array.from(segments).map(seg => {
    const ts = seg.querySelector('.segment-timestamp')?.textContent?.trim() || '';
    const text = seg.querySelector('.segment-text')?.textContent?.trim() || '';
    return `[${ts}] ${text}`;
  }).filter(l => l.length > 5);

  return lines.join('\n');
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== 'GET_TRANSCRIPT') return;

  (async () => {
    const meta = getVideoMeta();
    const transcript = await scrapeTranscript();
    sendResponse({ ...meta, transcript });
  })();

  return true; // keep channel open for async
});
