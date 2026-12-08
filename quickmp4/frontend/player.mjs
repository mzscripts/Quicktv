const RELAY_PREFIX = '/playback/';
const AUTOPLAY_BLOCKED = 'Autoplay was blocked. Press Play to start.';
const DASH_ERROR = 'Playback failed: the DASH manifest or its segments could not be loaded or decoded.';
const FORMAT_NAMES = { dash: 'DASH', hls: 'HLS', mp4: 'MP4', webm: 'WebM' };
const MEDIA_ERRORS = {
  1: 'playback was aborted',
  2: 'the connection to the Quicktv relay failed while loading media',
  3: 'the media data could not be decoded',
  4: 'this browser does not support the stream container, video codec or audio codec'
};
const CODEC_HINTS = [
  'video/mp4; codecs="avc1.42E01E"',
  'video/mp4; codecs="hvc1.1.6.L93.B0"',
  'video/mp4; codecs="hev1.1.6.L93.B0"',
  'audio/mp4; codecs="mp4a.40.2"',
  'audio/mp4; codecs="ac-3"'
];

function localElements(node, name) {
  return node?.getElementsByTagNameNS?.('*', name) || node?.getElementsByTagName?.(name) || [];
}

function safeIdentifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
}

function safeCodec(value) {
  return typeof value === 'string' && /^[A-Za-z0-9.,_-]{1,128}$/.test(value) ? value : null;
}

function safeMime(value) {
  return typeof value === 'string' && /^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(value) ? value : null;
}

function safeLanguage(value) {
  return typeof value === 'string' && /^[A-Za-z0-9-]{1,35}$/.test(value) ? value : null;
}

function safeDiagnosticText(value) {
  if (typeof value !== 'string') return null;
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\/playback\/[A-Za-z0-9_-]{43}/g, '/playback/[capability]')
    .replace(/\?[^\s"'<>]*/g, '[query]').slice(0, 180);
}

export function parseDashManifest(xml, Parser = globalThis.DOMParser) {
  if (typeof Parser !== 'function') throw new Error('DOMParser is unavailable');
  const document = new Parser().parseFromString(xml, 'application/xml');
  if (!document.documentElement || localElements(document, 'parsererror').length) throw new Error('Invalid DASH manifest XML');
  const adaptations = [...localElements(document, 'AdaptationSet')].map((adaptation) => {
    const reps = [...localElements(adaptation, 'Representation')];
    const adaptationMime = safeMime(adaptation.getAttribute('mimeType')) || '';
    const adaptationContent = (adaptation.getAttribute('contentType') || '').toLowerCase();
    const adaptationCodec = safeCodec(adaptation.getAttribute('codecs')) || '';
    const type = adaptationContent || (adaptationMime.startsWith('video/') ? 'video' : adaptationMime.startsWith('audio/') ? 'audio' : 'unknown');
    return {
      type,
      mimeType: adaptationMime || null,
      codec: adaptationCodec || null,
      language: safeLanguage(adaptation.getAttribute('lang') || adaptation.getAttribute('xml:lang')),
      colorProperties: [...localElements(adaptation, 'EssentialProperty'), ...localElements(adaptation, 'SupplementalProperty')]
        .map((item) => ({
          scheme: /cicp/i.test(item.getAttribute('schemeIdUri')) ? 'CICP' : /hdr|mastering/i.test(item.getAttribute('schemeIdUri')) ? 'HDR' : /colour|color|transfer/i.test(item.getAttribute('schemeIdUri')) ? 'color' : null,
          value: /^[A-Za-z0-9._:-]{1,80}$/.test(item.getAttribute('value') || '') ? item.getAttribute('value') : null
        }))
        .filter((item) => item.scheme),
      representations: reps.map((representation) => ({
        id: safeIdentifier(representation.getAttribute('id')),
        mimeType: safeMime(representation.getAttribute('mimeType')) || adaptationMime || null,
        codec: safeCodec(representation.getAttribute('codecs')) || adaptationCodec || null,
        width: Number(representation.getAttribute('width')) || null,
        height: Number(representation.getAttribute('height')) || null,
        bandwidth: Number(representation.getAttribute('bandwidth')) || null,
        frameRate: /^\d+(?:\/\d+)?$/.test(representation.getAttribute('frameRate') || '') ? representation.getAttribute('frameRate') : null
      }))
    };
  });
  const video = adaptations.filter((set) => set.type === 'video' || set.representations.some((rep) => rep.width || rep.height));
  const audio = adaptations.filter((set) => set.type === 'audio');
  return { video, audio };
}

export function codecSupport(representation, mediaSource = globalThis.MediaSource, mediaCapabilities = globalThis.navigator?.mediaCapabilities) {
  const codec = representation?.codec;
  const mimeType = safeMime(representation?.mimeType) || 'video/mp4';
  const safeCodecString = safeCodec(codec);
  const contentType = safeCodecString ? `${mimeType}; codecs="${safeCodecString}"` : mimeType;
  let isTypeSupported = null;
  try { if (typeof mediaSource?.isTypeSupported === 'function') isTypeSupported = mediaSource.isTypeSupported(contentType); } catch {}
  let profile = null;
  const hevc = safeCodecString?.match(/^(?:hvc1|hev1)\.([0-9]+)(?:\.([0-9]+))?\.(L|H)([0-9]+)(?:\.([A-Z0-9]+))?/i);
  if (hevc) profile = Number(hevc[1]) === 2 ? 'HEVC Main 10' : Number(hevc[1]) === 1 ? 'HEVC Main' : `HEVC profile ${hevc[1]}`;
  let decodingInfo = Promise.resolve(null);
  if (typeof mediaCapabilities?.decodingInfo === 'function' && representation?.width && representation?.height && representation?.bandwidth) {
    try {
      decodingInfo = Promise.resolve(mediaCapabilities.decodingInfo({
        type: 'media-source',
        video: { contentType, width: representation.width, height: representation.height, bitrate: representation.bandwidth, framerate: Number(representation.frameRate) || 30 }
      })).then((info) => ({ supported: info.supported, smooth: info.smooth, powerEfficient: info.powerEfficient })).catch(() => null);
    } catch {}
  }
  return {
    contentType,
    codec: safeCodecString,
    profile,
    isTypeSupported,
    decodingInfo
  };
}

export function safeDashError(event) {
  const detail = event?.error && typeof event.error === 'object' ? event.error : event || {};
  const rawMessage = detail.message || event?.event?.message || (typeof event?.error === 'string' ? event.error : null);
  const message = safeDiagnosticText(rawMessage);
  return {
    category: safeIdentifier(typeof event?.error === 'string' ? event.error : detail.category || event?.category) || null,
    code: Number.isFinite(Number(detail.code ?? event?.code)) ? Number(detail.code ?? event?.code) : null,
    message
  };
}

function safeDashResponse(event) {
  const xhr = event?.event?.request || event?.request;
  const rawStatus = Number(xhr?.status ?? xhr?.responseCode ?? event?.responseCode);
  const responseStatus = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
  const responseHeaders = {};
  const contentType = xhr?.getResponseHeader?.('content-type');
  const contentRange = xhr?.getResponseHeader?.('content-range');
  const contentLength = xhr?.getResponseHeader?.('content-length');
  const acceptRanges = xhr?.getResponseHeader?.('accept-ranges');
  const mimeType = safeMime(typeof contentType === 'string' ? contentType.split(';', 1)[0] : null);
  if (mimeType) responseHeaders['content-type'] = mimeType;
  if (typeof contentRange === 'string' && /^bytes \d+-\d+\/(?:\d+|\*)$/i.test(contentRange)) responseHeaders['content-range'] = contentRange;
  if (typeof contentLength === 'string' && /^\d+$/.test(contentLength)) responseHeaders['content-length'] = contentLength;
  if (typeof acceptRanges === 'string' && /^(?:bytes|none)$/i.test(acceptRanges)) responseHeaders['accept-ranges'] = acceptRanges.toLowerCase();
  const rawMediaType = xhr?.mediaType || event?.mediaType || event?.request?.mediaType;
  const mediaType = rawMediaType === 'audio' || rawMediaType === 'video' ? rawMediaType : null;
  return { responseStatus, responseHeaders, mediaType };
}

function codecFailureMessage(support) {
  if (/^(hvc1|hev1)\./i.test(support.codec || '')) {
    return `This browser cannot decode the selected ${support.profile || 'HEVC'} profile/level (${support.codec}). Choose a compatible H.264 release in MovieBox.`;
  }
  return `This browser does not support the selected video codec (${support.codec || support.contentType}). Choose a compatible video release in MovieBox.`;
}

function trace(step, details = {}) {
  try { console.debug('[quicktv-playback]', step, details); } catch {}
}

// Only same-origin Quicktv capability links are played; the original upstream or sidecar URL is never used.
export function relayUrl(value, origin) {
  if (typeof value !== 'string' || typeof origin !== 'string') return null;
  let url;
  try { url = new URL(value, origin); } catch { return null; }
  if (url.origin !== origin || !url.pathname.startsWith(RELAY_PREFIX)) return null;
  return url;
}

// Trust the reported format first, then fall back to the file extension of the relayed path.
export function mediaFormat(message) {
  const declared = typeof message?.format === 'string' ? message.format.toLowerCase() : '';
  if (declared === 'dash' || declared === 'hls' || declared === 'mp4' || declared === 'webm') return declared;
  let pathname = '';
  try { pathname = new URL(message?.url, 'http://localhost').pathname.toLowerCase(); } catch { return 'stream'; }
  if (pathname.endsWith('.mpd')) return 'dash';
  if (pathname.endsWith('.m3u8')) return 'hls';
  if (pathname.endsWith('.mp4')) return 'mp4';
  if (pathname.endsWith('.webm')) return 'webm';
  return 'stream';
}

export function createPlayer({ video, status, playButton, createDashPlayer, errorEvent = 'error', dashEvents = {}, origin = globalThis.location?.origin, transport = 'legacy', workerOrigin = '', onLifecycle = () => {}, fetchImpl = globalThis.fetch }) {
  let dash = null;
  let active = false;
  let attempt = 0;
  let phase = 'idle';
  let label = '';
  let autoplayAttempted = false;
  let eventId = null;
  let decodedFrameCount = 0;
  let lastHealthReport = 0;
  let videoDecodeWarningShown = false;
  let frameCallbackId = null;
  let sourceGeneration = 0;

  const setStatus = (text, tone = 'info') => {
    status.textContent = text;
    if (status.dataset) status.dataset.tone = tone;
  };
  const showPlay = (visible) => { if (playButton) playButton.hidden = !visible; };
  const canPlayNative = (type) => typeof video.canPlayType === 'function' && video.canPlayType(type) !== '';

  function tryPlay() {
    const current = ++attempt;
    let result;
    try { result = video.play(); }
    catch { showPlay(true); return; }
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        if (current !== attempt) return;
        showPlay(true);
        phase = 'blocked';
        setStatus(AUTOPLAY_BLOCKED, 'warn');
      });
    }
  }

  function stop() {
    if (active && eventId) onLifecycle(eventId, false);
    attempt += 1;
    active = false;
    phase = 'idle';
    label = '';
    eventId = null;
    autoplayAttempted = false;
    decodedFrameCount = 0;
    lastHealthReport = 0;
    videoDecodeWarningShown = false;
    if (frameCallbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(frameCallbackId); } catch {}
    }
    frameCallbackId = null;
    showPlay(false);
    if (dash) {
      try { dash.reset(); } catch {}
      dash = null;
    }
    try { video.pause(); } catch {}
    if (video.removeAttribute) video.removeAttribute('src');
    try { video.load?.(); } catch {}
  }

  // Keep the source and the visible player: a failure must be readable, not silently removed.
  function fail(message) {
    if (active && eventId) onLifecycle(eventId, false);
    active = false;
    phase = 'error';
    videoDecodeWarningShown = false;
    showPlay(true);
    if (frameCallbackId !== null && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(frameCallbackId); } catch {}
    }
    frameCallbackId = null;
    try { video.pause(); } catch {}
    if (dash) { try { dash.reset(); } catch {} dash = null; }
    setStatus(message, 'error');
  }

  function reportVideoHealth(reason) {
    if (!active) return;
    const now = Date.now();
    if (reason === 'timeupdate' && now - lastHealthReport < 5000) return;
    lastHealthReport = now;
    const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
    const decoded = Number.isFinite(quality?.totalVideoFrames) ? quality.totalVideoFrames : Number.isFinite(video.webkitDecodedFrameCount) ? video.webkitDecodedFrameCount : null;
    const dropped = Number.isFinite(quality?.droppedVideoFrames) ? quality.droppedVideoFrames : Number.isFinite(video.webkitDroppedFrameCount) ? video.webkitDroppedFrameCount : null;
    const framesObserved = decodedFrameCount > 0 || (decoded !== null && decoded > 0);
    if (videoDecodeWarningShown && framesObserved) {
      videoDecodeWarningShown = false;
      setStatus('Playing; video frames are now being decoded.', 'ok');
    }
    if (!videoDecodeWarningShown && video.currentTime >= 10 && !framesObserved && (video.videoWidth === 0 || (decoded === 0 && decoded !== null))) {
      videoDecodeWarningShown = true;
      setStatus(`Audio or playback time is advancing, but no video frames are being decoded (${video.videoWidth}×${video.videoHeight}, ${decoded ?? 'no frame counter'} frames). Check the selected video codec/profile or the video initialization segment.`, 'error');
    }
    trace('video-health', {
      reason,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      decodedFrames: decoded,
      droppedFrames: dropped,
      videoFrameCallbacks: decodedFrameCount,
      framesObserved
    });
  }

  function bindDashDiagnostics(instance) {
    const events = dashEvents;
    instance.on?.(events.error || errorEvent, (event) => {
      if (!active) return;
      const detail = safeDashError(event);
      const response = safeDashResponse(event);
      trace('dash-error', { ...detail, ...response });
      if ([401, 403].includes(response.responseStatus)) {
        fail('The upstream source rejected playback authorization.');
      } else if ([404, 410, 419].includes(response.responseStatus)) {
        fail('The upstream media resource is no longer available or its signed URL expired.');
      } else {
        fail(detail.message ? `DASH.js error (${detail.category || 'unknown'} ${detail.code ?? 'no code'}): ${detail.message}` : DASH_ERROR);
      }
    });
    if (events.manifestLoaded) instance.on?.(events.manifestLoaded, () => {
      const audio = instance.getCurrentTrackFor?.('audio');
      trace('dash-manifest-loaded', { audioLanguage: safeLanguage(audio?.lang), audioCodec: safeCodec(audio?.codec) });
    });
    if (events.trackRendered) instance.on?.(events.trackRendered, (event) => {
      const track = event?.newMediaInfo || event?.mediaInfo || instance.getCurrentTrackFor?.(event?.mediaType);
      if (event?.mediaType === 'audio') trace('dash-selected-audio', { language: safeLanguage(track?.lang), codec: safeCodec(track?.codec) });
    });
    if (events.fragmentCompleted) instance.on?.(events.fragmentCompleted, (event) => {
      if (!active) return;
      const request = event?.request || {};
      const mediaType = request.mediaType === 'audio' ? 'audio' : request.mediaType === 'video' ? 'video' : null;
      if (!mediaType) return;
      trace('dash-fragment-response', {
        mediaType, segmentType: safeIdentifier(request.type) || 'segment',
        status: Number.isInteger(request.responseCode) ? request.responseCode : null,
        representationId: safeIdentifier(request.representationId)
      });
    });
    if (events.qualityRendered) instance.on?.(events.qualityRendered, (event) => {
      if (event?.mediaType !== 'video') return;
      const rep = event.newRepresentation || instance.getCurrentRepresentationForType?.('video') || {};
      const selected = {
      id: safeIdentifier(rep.id), codec: safeCodec(rep.codecs), mimeType: safeMime(rep.mimeType),
        width: Number(rep.width) || null, height: Number(rep.height) || null,
        bandwidth: Number(rep.bandwidth) || null
      };
      trace('dash-video-representation', selected);
      const support = inspectCodec(selected, 'selected-representation');
      if (support.isTypeSupported === false) {
        fail(codecFailureMessage(support));
      }
    });
  }

  function inspectCodec(representation, source) {
    const support = codecSupport(representation);
    trace('dash-codec-support', {
      source, codec: support.codec, mimeType: representation.mimeType || null,
      profile: support.profile, width: representation.width || null, height: representation.height || null,
      isTypeSupported: support.isTypeSupported
    });
    support.decodingInfo.then((info) => {
      if (info) trace('media-capabilities', { codec: support.codec, ...info });
      if (info?.supported === false && source === 'selected-representation' && active) {
        fail(`The browser reports that the selected video representation cannot be decoded (${support.codec || support.contentType}). Choose a compatible video release in MovieBox.`);
      }
    });
    return support;
  }

  function inspectManifestText(xml) {
    const manifest = parseDashManifest(xml);
    const video = manifest.video.flatMap((set) => set.representations.map((rep) => ({ ...rep, mimeType: rep.mimeType || set.mimeType, codec: rep.codec || set.codec, colorProperties: set.colorProperties })));
    const audio = manifest.audio.map((set) => ({ language: set.language, codec: set.codec, mimeType: set.mimeType }));
    trace('dash-manifest-metadata', { video, audio });
    const support = video.map((rep) => inspectCodec(rep, 'manifest-representation'));
    manifest.audio.forEach((set) => set.representations.forEach((rep) => {
      inspectCodec({ ...rep, mimeType: rep.mimeType || set.mimeType, codec: rep.codec || set.codec }, 'audio-representation');
    }));
    if (video.length && support.every((codec) => codec.isTypeSupported === false)) {
      const codec = support[0].codec;
      fail(codecFailureMessage(support[0]));
    }
    if (audio.length) {
      const selected = dash?.getCurrentTrackFor?.('audio');
      trace('dash-selected-audio', { language: safeLanguage(selected?.lang) || audio[0].language || null, codec: safeCodec(selected?.codec) || audio[0].codec || null });
    }
  }

  function inspectManifest(url, token) {
    if (typeof fetchImpl !== 'function') return;
    fetchImpl(url.href, { credentials: 'same-origin', cache: 'no-store' }).then(async (response) => {
      const contentType = safeMime((response.headers.get('content-type') || '').split(';', 1)[0]) || 'unknown';
      trace('dash-manifest-response', { status: response.status, contentType });
      if (!response.ok || token !== attempt) return;
      inspectManifestText(await response.text());
    }).catch(() => trace('dash-manifest-response', { status: 'unavailable', contentType: 'unknown' }));
  }

  function mediaErrorText() {
    const error = video.error || {};
    const code = Number(error.code) || 0;
    const reason = MEDIA_ERRORS[code] || 'the browser reported an unknown media error';
    const safeDetail = safeDiagnosticText(error.message);
    const detail = safeDetail && safeDetail !== '[URL]'
      ? ` (${safeDetail.slice(0, 120)})`
      : '';
    return `Playback failed: ${reason}${detail}.`;
  }

  video.addEventListener?.('loadedmetadata', () => {
    if (!active) return;
    phase = 'ready';
    setStatus(`Ready to play: ${label}.`, 'ok');
    trace('media-metadata', { format: label, hasSource: Boolean(video.src) });
    reportVideoHealth('loadedmetadata');
    if (typeof video.requestVideoFrameCallback === 'function') {
      const frame = () => {
        if (!active) return;
        decodedFrameCount += 1;
        reportVideoHealth('video-frame');
        frameCallbackId = video.requestVideoFrameCallback(frame);
      };
      frameCallbackId = video.requestVideoFrameCallback(frame);
    }
    if (!autoplayAttempted) { autoplayAttempted = true; tryPlay(); }
  });
  video.addEventListener?.('canplay', () => { if (active && phase === 'loading') { phase = 'ready'; setStatus(`Ready to play: ${label}.`, 'ok'); } });
  video.addEventListener?.('playing', () => {
    if (!active) return;
    phase = 'playing';
    showPlay(false);
    setStatus('Playing.', 'ok');
    trace('media-playing', {});
    reportVideoHealth('playing');
  });
  video.addEventListener?.('timeupdate', () => reportVideoHealth('timeupdate'));
  video.addEventListener?.('waiting', () => { if (active) setStatus('Buffering from the Quicktv relay…'); });
  video.addEventListener?.('stalled', () => { if (active) setStatus('Media stalled: no data from the Quicktv relay yet.'); });
  video.addEventListener?.('error', () => {
    if (!active) return;
    const code = Number(video.error?.code) || 0;
    trace('media-error', {
      code, format: label, hasSource: Boolean(video.src),
      message: safeDiagnosticText(video.error?.message),
      width: video.videoWidth || 0, height: video.videoHeight || 0
    });
    fail(mediaErrorText());
  });
  video.addEventListener?.('ended', () => {
    if (!active) return;
    active = false;
    phase = 'ended';
    if (eventId) onLifecycle(eventId, false);
    setStatus('Playback finished.', 'ok');
  });
  video.addEventListener?.('play', () => showPlay(false));
  playButton?.addEventListener?.('click', () => { showPlay(false); tryPlay(); });

  function load(message) {
    stop();
    const format = mediaFormat(message);
    let url = relayUrl(message && message.url, origin);
    if (transport === 'worker' && typeof message?.worker_url === 'string') {
      try {
        const configured = new URL(workerOrigin);
        const candidate = new URL(message.worker_url);
        if (configured.protocol === 'https:' && candidate.origin === configured.origin &&
            /^\/media\/v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\/|$)/.test(candidate.pathname)) {
          url = candidate;
        } else {
          url = null;
        }
      } catch {
        url = null;
      }
    }
    trace('capture', {
      eventType: message?.type || null,
      format,
      source: message?.source || null,
      hasUrl: typeof message?.url === 'string',
      relayLink: Boolean(url),
      eventId: message?.event_id || null
    });
    if (!url) {
      let parsed = null;
      try { parsed = new URL(message && message.url, origin); } catch {}
      const foreignRelay = parsed && parsed.pathname.startsWith(RELAY_PREFIX) && parsed.origin !== origin;
      if (foreignRelay) {
        setStatus(`The capture link belongs to ${parsed.origin}, but this page is ${origin}. Set PLAYBACK_PUBLIC_ORIGIN to the address you open in the browser.`, 'error');
        trace('capture-rejected', { reason: 'relay-origin-mismatch', linkOrigin: parsed.origin, pageOrigin: origin });
      } else {
        setStatus(transport === 'worker'
          ? 'Browser playback needs an authorized Worker or legacy Quicktv playback link.'
          : 'Browser playback needs a Quicktv playback link; this capture is not relayed through Quicktv.', 'error');
        trace('capture-rejected', { reason: 'not-a-relay-link' });
      }
      return false;
    }
    if (format === 'dash' && typeof createDashPlayer !== 'function') {
      setStatus('DASH playback is unavailable in this build.', 'error');
      return false;
    }
    if (format === 'hls' && !canPlayNative('application/vnd.apple.mpegurl')) {
      setStatus('HLS playback needs native browser support; no HLS player is bundled.', 'error');
      return false;
    }

    const name = FORMAT_NAMES[format] || format.toUpperCase();
    const captured = Date.parse(message.captured_at || '');
    label = `${name} stream`;
    const when = Number.isNaN(captured) ? '' : ` captured at ${new Date(captured).toLocaleTimeString()}`;
    if (format === 'mp4' || format === 'webm') {
      trace('codec-support', Object.fromEntries(CODEC_HINTS.map((hint) => [hint, canPlayNative(hint)])));
    }

    active = true;
    eventId = typeof message.event_id === 'string' ? message.event_id : null;
    if (eventId) onLifecycle(eventId, true);
    phase = 'loading';
    autoplayAttempted = false;
    if (format === 'dash') {
      setStatus(`Captured ${label}${when}. Loading the DASH manifest…`);
      dash = createDashPlayer();
      bindDashDiagnostics(dash);
      dash.initialize(video, url.href, false);
      inspectManifest(url, attempt);
      trace('dash-initialized', { relayPath: true });
    } else {
      setStatus(`Captured ${label}${when}. Loading media from the Quicktv relay…`);
      video.src = url.href;
      try { video.load?.(); } catch {}
      trace('media-source-assigned', { format });
    }
    return true;
  }

  function refreshWorkerSource(message) {
    if (!active || transport !== 'worker' || typeof message?.worker_url !== 'string') return false;
    let url;
    try {
      const configured = new URL(workerOrigin);
      const candidate = new URL(message.worker_url);
      if (configured.protocol !== 'https:' || candidate.origin !== configured.origin ||
          !/^\/media\/v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\/|$)/.test(candidate.pathname)) return false;
      url = candidate;
    } catch {
      return false;
    }
    const generation = ++sourceGeneration;
    const position = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const wasPaused = video.paused;
    const restore = () => {
      if (!active || generation !== sourceGeneration) return;
      if (position > 0) {
        try { video.currentTime = position; } catch {}
      }
      if (!wasPaused) tryPlay();
    };
    if (dash) {
      try { dash.reset(); } catch {}
      dash = null;
    }
    if (formatNameForUrl(url.href) === 'dash') {
      dash = createDashPlayer();
      bindDashDiagnostics(dash);
      dash.initialize(video, url.href, false);
      video.addEventListener?.('loadedmetadata', restore, { once: true });
    } else {
      video.addEventListener?.('loadedmetadata', restore, { once: true });
      video.src = url.href;
      try { video.load?.(); } catch { return false; }
    }
    setStatus('Playback capability renewed; continuing at your current position.', 'info');
    return true;
  }

  function formatNameForUrl(value) {
    try { return new URL(value).pathname.toLowerCase().endsWith('.mpd') ? 'dash' : 'mp4'; } catch { return 'stream'; }
  }

  return { load, stop, refreshWorkerSource, isActive: () => active };
}
