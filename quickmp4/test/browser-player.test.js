'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { PlaybackRelay } = require('../src/terminal/playback-relay');

const ORIGIN = 'http://localhost:3000';
const CAPABILITY = 'a'.repeat(43);
const RELAY_URL = `${ORIGIN}/playback/${CAPABILITY}/https/cdn.example/dash/movie/index.mpd`;
const MP4_URL = `${ORIGIN}/playback/${CAPABILITY}/media/h265/movie.mp4`;

function fakeVideo() {
  const listeners = {};
  return {
    src: '', paused: true, plays: 0, loads: 0, playResult: null,
    addEventListener(name, callback) { (listeners[name] ||= []).push(callback); },
    removeEventListener(name, callback) { listeners[name] = (listeners[name] || []).filter((cb) => cb !== callback); },
    dispatch(name) { for (const callback of [...(listeners[name] || [])]) callback(); },
    removeAttribute(name) { if (name === 'src') this.src = ''; },
    pause() { this.paused = true; },
    load() { this.loads += 1; },
    play() { this.plays += 1; this.paused = false; return this.playResult || Promise.resolve(); }
  };
}

function fakeDash() {
  const handlers = {};
  return {
    sources: [], resets: 0,
    on(name, callback) { (handlers[name] ||= []).push(callback); },
    initialize(_video, src) { this.sources.push(src); },
    reset() { this.resets += 1; },
    emit(name, event) { for (const callback of [...(handlers[name] || [])]) callback(event); }
  };
}

async function harness({ createDashPlayer, fetchImpl = async () => ({ ok: false, status: 404, headers: { get: () => null } }), dashEvents, transport = 'legacy', workerOrigin = '' } = {}) {
  const { createPlayer } = await import(pathToFileURL(require.resolve('../frontend/player.mjs')));
  const video = fakeVideo();
  const status = { textContent: '' };
  const playButton = { hidden: true, addEventListener() {} };
  const dashes = [];
  const player = createPlayer({
    video, status, playButton, origin: ORIGIN,
    createDashPlayer: createDashPlayer || (() => { const dash = fakeDash(); dashes.push(dash); return dash; }),
    fetchImpl, dashEvents, transport, workerOrigin
  });
  return { player, video, status, playButton, dashes };
}

test('a capture loads the Quicktv relay link into the DASH player and requests playback', async () => {
  const { player, video, status, dashes } = await harness();
  assert.equal(player.load({ event_id: 'one', url: RELAY_URL, format: 'dash', captured_at: '2026-12-01T12:00:00.000Z' }), true);
  assert.equal(dashes.length, 1);
  assert.deepEqual(dashes[0].sources, [RELAY_URL]);
  assert.match(status.textContent, /Loading the DASH manifest/);
  video.dispatch('loadedmetadata');
  assert.equal(video.plays, 1);
  assert.match(status.textContent, /Ready to play: DASH stream/);
});

test('DASH diagnostics use actual requests and never issue HEAD probes', async () => {
  const calls = [];
  const logs = [];
  const originalDebug = console.debug;
  console.debug = (...args) => logs.push(args);
  try {
    const { player, dashes } = await harness({
      fetchImpl: (url, options) => {
        calls.push({ url, method: options.method || 'GET' });
        return new Promise(() => {});
      },
      dashEvents: { fragmentCompleted: 'fragment-completed' }
    });
    player.load({ url: RELAY_URL, format: 'dash' });
    dashes[0].emit('fragment-completed', { request: {
      mediaType: 'video', type: 'Media Segment', responseCode: 206, representationId: 'v1'
    } });
    dashes[0].emit('fragment-completed', { request: {
      mediaType: 'audio', type: 'Media Segment', responseCode: 200, representationId: 'a1'
    } });
    assert.deepEqual(calls.map((call) => call.method), ['GET']);
    const responses = logs.filter(([, step]) => step === 'dash-fragment-response').map(([, , details]) => details);
    assert.deepEqual(responses.map(({ mediaType, status }) => [mediaType, status]), [['video', 206], ['audio', 200]]);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(CAPABILITY));
  } finally {
    console.debug = originalDebug;
  }
});

test('DASH 428 errors report only sanitized status and allowlisted response headers', async () => {
  const logs = [];
  const originalDebug = console.debug;
  console.debug = (...args) => logs.push(args);
  try {
    const { player, dashes } = await harness({
      fetchImpl: () => new Promise(() => {}),
      dashEvents: { error: 'dash-error' }
    });
    player.load({ url: RELAY_URL, format: 'dash' });
    dashes[0].emit('dash-error', { error: {
      code: 27,
      message: `Request failed at https://cdn.example/resource/h265/segment.mp4?signature=private`
    }, event: { request: {
      status: 428,
      mediaType: 'video',
      getResponseHeader(name) {
        return {
          'content-type': 'video/mp4; codecs="hvc1"',
          'content-range': 'bytes 0-99/1000',
          'content-length': '100',
          'accept-ranges': 'bytes',
          'set-cookie': 'private-cookie'
        }[name] || null;
      }
    } } });
    const diagnostic = logs.find(([, step]) => step === 'dash-error')?.[2];
    assert.equal(diagnostic.responseStatus, 428);
    assert.equal(diagnostic.mediaType, 'video');
    assert.deepEqual(diagnostic.responseHeaders, {
      'content-type': 'video/mp4',
      'content-range': 'bytes 0-99/1000',
      'content-length': '100',
      'accept-ranges': 'bytes'
    });
    assert.doesNotMatch(JSON.stringify(logs), /signature=private|private-cookie|cdn\.example|resource\/h265|[?]signature/);
  } finally {
    console.debug = originalDebug;
  }
});

test('DASH authorization and expired-upstream errors are reported distinctly', async () => {
  const { player, status, dashes } = await harness({
    fetchImpl: () => new Promise(() => {}),
    dashEvents: { error: 'dash-error' }
  });
  player.load({ url: RELAY_URL, format: 'dash' });
  dashes[0].emit('dash-error', { event: { request: { status: 403 } } });
  assert.equal(status.textContent, 'The upstream source rejected playback authorization.');
});

test('an MP4 capture uses the native video element and never initializes dashjs', async () => {
  const { player, video, status, dashes } = await harness();
  assert.equal(player.load({ event_id: 'one', url: MP4_URL, format: 'mp4', captured_at: '2026-12-01T12:00:00.000Z' }), true);
  assert.equal(dashes.length, 0);
  assert.equal(video.src, MP4_URL);
  assert.match(status.textContent, /MP4 stream/);
  assert.match(status.textContent, /Loading media from the Quicktv relay/);
  video.dispatch('loadedmetadata');
  assert.equal(video.plays, 1);
  assert.match(status.textContent, /Ready to play: MP4 stream/);
  const replacement = MP4_URL.replace('movie.mp4', 'other.mp4');
  assert.equal(player.load({ event_id: 'two', url: replacement, format: 'mp4' }), true);
  assert.equal(video.src, replacement, 'a second capture replaces the previous movie');
  video.dispatch('playing');
  assert.match(status.textContent, /Playing\./);
});

test('the format is taken from the capture event and falls back to the relayed file extension', async () => {
  const { player, video, dashes } = await harness();
  assert.equal(player.load({ url: MP4_URL, format: 'stream' }), true);
  assert.equal(dashes.length, 0, 'the extension decides MP4 playback');
  assert.equal(video.src, MP4_URL);
  player.load({ url: RELAY_URL.replace('.mpd', '.mp4'), format: 'unknown' });
  assert.equal(dashes.length, 0);
  player.load({ url: RELAY_URL, format: 'dash' });
  assert.equal(dashes.length, 1);
});

test('a browser decode failure stays visible and keeps the source instead of hiding the player', async () => {
  const { player, video, status, playButton } = await harness();
  player.load({ url: MP4_URL, format: 'mp4' });
  video.error = { code: 4, message: 'DEMUXER_ERROR_COULD_NOT_OPEN' };
  video.dispatch('error');
  assert.match(status.textContent, /Playback failed: this browser does not support/);
  assert.match(status.textContent, /DEMUXER_ERROR_COULD_NOT_OPEN/);
  assert.equal(video.src, MP4_URL, 'the relay source is not silently removed');
  assert.equal(playButton.hidden, false);
  assert.equal(player.isActive(), false);
  assert.doesNotMatch(status.textContent, /https?:\/\//, 'diagnostics never echo the relay URL');
});

test('a second capture replaces the previous movie and resets its player', async () => {
  const { player, video, dashes } = await harness();
  player.load({ event_id: 'one', url: RELAY_URL, format: 'dash' });
  const next = RELAY_URL.replace('movie/index.mpd', 'other/index.mpd');
  player.load({ event_id: 'two', url: next, format: 'dash' });
  assert.equal(dashes.length, 2);
  assert.equal(dashes[0].resets, 1);
  assert.deepEqual(dashes[1].sources, [next]);
  video.dispatch('loadedmetadata');
  assert.equal(video.plays, 1, 'only the current movie is played');
});

test('stopping clears the source and the dash instance', async () => {
  const { player, video, dashes } = await harness();
  player.load({ event_id: 'one', url: RELAY_URL, format: 'dash' });
  player.stop();
  assert.equal(dashes[0].resets, 1);
  assert.equal(video.src, '');
  assert.equal(video.paused, true);
  assert.equal(player.isActive(), false);
  video.dispatch('loadedmetadata');
  assert.equal(video.plays, 0, 'a stale metadata event cannot start playback');
});

test('non-relay, cross-origin and unsafe links are refused with a useful message', async () => {
  const { player, dashes, status } = await harness();
  for (const url of [
    'https://media.example/movie.mp4?sig=secret',
    `http://127.0.0.1:34545/https/cdn.example/a.mpd`,
    'javascript:alert(1)'
  ]) {
    assert.equal(player.load({ url, format: 'dash' }), false, url);
    assert.match(status.textContent, /needs a Quicktv playback link/);
  }
  assert.equal(player.load({ url: 'http://evil.example/playback/x/https/a.mpd', format: 'dash' }), false);
  assert.match(status.textContent, /belongs to http:\/\/evil\.example/);
  assert.equal(dashes.length, 0);
});

test('a relay link from another origin explains the misconfiguration instead of pretending it was not relayed', async () => {
  const { player, video, status } = await harness();
  const foreign = `http://localhost:0/playback/${CAPABILITY}/https/cdn.example/movie.mp4`;
  assert.equal(player.load({ url: foreign, format: 'mp4' }), false);
  assert.match(status.textContent, /belongs to http:\/\/localhost:0, but this page is http:\/\/localhost:3000/);
  assert.match(status.textContent, /PLAYBACK_PUBLIC_ORIGIN/);
  assert.doesNotMatch(status.textContent, new RegExp(CAPABILITY), 'the capability itself is never echoed');
  assert.equal(video.src, '');
  assert.equal(player.isActive(), false);
});

test('autoplay rejection shows the Play button; unsupported formats and decode errors explain themselves', async () => {
  const { player, video, status } = await harness();
  video.playResult = Promise.reject(new Error('NotAllowedError'));
  player.load({ url: RELAY_URL, format: 'dash' });
  video.dispatch('loadedmetadata');
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(status.textContent, /Autoplay was blocked/);

  video.playResult = null;
  video.canPlayType = () => '';
  assert.equal(player.load({ url: RELAY_URL, format: 'hls' }), false);
  assert.match(status.textContent, /HLS playback needs native browser support/);
  assert.equal(player.isActive(), false, 'the previous movie was cleared');

  const plain = await import(pathToFileURL(require.resolve('../frontend/player.mjs')));
  const bareStatus = { textContent: '' };
  const bare = plain.createPlayer({ video: fakeVideo(), status: bareStatus, origin: ORIGIN });
  assert.equal(bare.load({ url: RELAY_URL, format: 'dash' }), false);
  assert.match(bareStatus.textContent, /DASH playback is unavailable/);

  const broken = await harness();
  broken.player.load({ url: RELAY_URL, format: 'dash' });
  broken.dashes[0].emit('error');
  assert.match(broken.status.textContent, /Playback failed/);
  assert.equal(broken.player.isActive(), false);
});

test('relayed manifests and segments keep browser-usable content types and revoke with the session', async () => {
  const requests = [];
  const relay = new PlaybackRelay({
    origin: ORIGIN,
    httpRequest: (options) => {
      const request = new EventEmitter();
      request.options = options;
      request.setTimeout = () => {};
      request.end = () => {};
      request.destroy = () => {};
      requests.push(request);
      return request;
    }
  });
  const session = { finished: false };
  const link = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/dash/movie/index.mpd?sig=private');
  const request = (url) => ({ url: new URL(url).pathname, method: 'GET', headers: {} });
  const sink = () => {
    const response = new PassThrough();
    const chunks = [];
    response.writeHead = (status, headers) => { response.status = status; response.headers = headers; };
    response.body = new Promise((resolve) => response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8'))));
    response.on('data', (chunk) => chunks.push(chunk));
    return response;
  };

  const manifest = sink();
  await relay.handle(request(link.url), manifest);
  const upstreamManifest = new PassThrough();
  upstreamManifest.statusCode = 200;
  upstreamManifest.headers = { 'content-type': 'text/xml' };
  requests[0].emit('response', upstreamManifest);
  upstreamManifest.end('<MPD><Period><AdaptationSet><Representation><BaseURL>chunks/</BaseURL></Representation></AdaptationSet></Period></MPD>');
  await manifest.body;
  assert.equal(manifest.headers['content-type'], 'application/dash+xml');
  assert.equal(manifest.headers['cache-control'], 'private, no-store');

  const segment = sink();
  await relay.handle(request(link.url.replace('index.mpd', 'chunks/init.m4s')), segment);
  const upstreamSegment = new PassThrough();
  upstreamSegment.statusCode = 206;
  upstreamSegment.headers = { 'content-type': 'video/iso.segment', 'content-range': 'bytes 0-9/100' };
  requests[1].emit('response', upstreamSegment);
  upstreamSegment.end('0123456789');
  await segment.body;
  assert.equal(segment.status, 206);
  assert.equal(segment.headers['content-type'], 'video/iso.segment');

  relay.revokeSession(session);
  const revoked = sink();
  await relay.handle(request(link.url), revoked);
  assert.equal(revoked.status, 410);
});

test('Worker source renewal preserves active playback position', async () => {
  const { player, video, status } = await harness({
    transport: 'worker',
    workerOrigin: 'https://worker.example'
  });
  const legacyUrl = `${ORIGIN}/playback/${CAPABILITY}/h265/movie.mp4`;
  assert.equal(player.load({ event_id: 'renew', url: legacyUrl, format: 'mp4', worker_url: 'https://worker.example/media/v1.old.resource/movie.mp4' }), true);
  video.currentTime = 42;
  video.paused = false;
  assert.equal(player.refreshWorkerSource({
    worker_url: 'https://worker.example/media/v1.new.resource/movie.mp4'
  }), true);
  assert.equal(video.src, 'https://worker.example/media/v1.new.resource/movie.mp4');
  video.dispatch('loadedmetadata');
  assert.equal(video.currentTime, 42);
  player.stop();
  assert.equal(player.isActive(), false);
});
