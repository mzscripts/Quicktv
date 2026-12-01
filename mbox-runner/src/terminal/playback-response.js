'use strict';

function streamType(url, sidecar) {
  if (typeof url === 'string') {
    const lower = url.toLowerCase();
    if (/\.m3u8(?:\b|\s|$)/.test(lower)) return 'hls';
    if (/\.mpd(?:\b|\s|$)/.test(lower) || lower.includes('/dash/')) return 'dash';
  }
  return sidecar ? 'dash' : 'direct';
}

function normalizePlaybackCapture(capture) {
  if (!capture || capture.rawUrlPresent !== true || typeof capture.url !== 'string' || !capture.url) return null;
  const headers = {};
  if (Array.isArray(capture.headers)) {
    for (const header of capture.headers) {
      if (typeof header?.name !== 'string' || !header.name) continue;
      // The shim stores redacted values only; repeat the guarantee at the API boundary.
      headers[header.name.toLowerCase()] = '[REDACTED]';
    }
  }
  return {
    status: 'ready',
    stream: { url: capture.url, type: streamType(capture.url, capture.sidecar === true) },
    audio: { language: null },
    subtitles: capture.rawSubtitlePresent === true ? [{ selected: true }] : [],
    quality: Number.isInteger(capture.quality) && capture.quality > 0 ? `${capture.quality}p` : null,
    expires_at: null,
    headers
  };
}

module.exports = { normalizePlaybackCapture };
