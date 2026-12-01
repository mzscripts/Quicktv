'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { TerminalService } = require('../src/services/terminal');

test('playback events go only to the owning authenticated session and stop after disconnect or cleanup', (t) => {
  const service = new TerminalService();
  t.after(() => service.shutdown());
  const framesA = []; const framesB = [];
  const sessionA = { finished: false, ws: { readyState: 1, bufferedAmount: 0, send: (frame) => framesA.push(JSON.parse(frame)) } };
  const sessionB = { finished: false, ws: { readyState: 1, bufferedAmount: 0, send: (frame) => framesB.push(JSON.parse(frame)) } };
  service.activeSession = sessionA;
  const first = { type: 'playback_ready', event_id: 'one', source: 'vlc_process', url: 'https://media.example/video.mp4?sig=a%2Fb', format: 'mp4', captured_at: '2026-12-01T12:00:00.000Z' };
  const second = { ...first, event_id: 'two', url: 'https://media.example/next.m3u8?sig=two', format: 'hls' };
  assert.equal(service.sendPlaybackEvent(sessionA, first), true);
  assert.equal(service.sendPlaybackEvent(sessionA, second), false);
  assert.equal(service.sendPlaybackEvent(sessionB, first), false);
  assert.equal(framesA.length, 3);
  // A direct MP4 capture becomes a same-origin capability so the browser can play it.
  assert.equal(framesA[0].type, 'playback_ready');
  assert.equal(framesA[0].source, 'quicktv_relay');
  assert.equal(framesA[0].format, 'mp4');
  assert.match(framesA[0].url, /^http:\/\/localhost:3000\/playback\/[A-Za-z0-9_-]{43}\/video\.mp4$/);
  assert.doesNotMatch(JSON.stringify(framesA[0]), /sig=|media\.example/);
  assert.ok(Date.parse(framesA[0].expires_at) > Date.now());
  assert.equal(framesA[1].type, 'playback_revoked');
  assert.equal(framesA[1].event_id, framesA[0].event_id);
  assert.equal(framesA[1].reason, 'replaced');
  // Multi-file direct manifests are reported without exposing their signed upstream URL.
  assert.equal(framesA[2].type, 'playback_unavailable');
  assert.equal(framesA[2].reason, 'unsupported_direct_format');
  assert.equal(framesA[2].format, 'hls');
  assert.doesNotMatch(JSON.stringify(framesA[2]), /sig=|media\.example/);
  assert.equal(service.playbackRelay.records.size, 0, 'replacing with an unsupported format revokes the old playback');
  assert.deepEqual(framesB, []);
  sessionA.ws.readyState = 3;
  assert.equal(service.sendPlaybackEvent(sessionA, first), false);
  sessionA.ws.readyState = 1; sessionA.finished = true;
  assert.equal(service.sendPlaybackEvent(sessionA, first), false);
  service.activeSession = null;
});

test('playback event send failures do not escape to process-monitor callers', (t) => {
  const service = new TerminalService();
  t.after(() => service.shutdown());
  const session = { finished: false, ws: { readyState: 1, bufferedAmount: 0, send() { throw new Error('socket send failed'); } } };
  service.activeSession = session;
  assert.doesNotThrow(() => service.sendPlaybackEvent(session, { type: 'playback_ready' }));
  service.activeSession = null;
});

test('StreamRelay candidates become host links without exposing loopback URL or query credentials', (t) => {
  const service = new TerminalService();
  t.after(() => service.shutdown());
  const frames = [];
  const session = { finished: false, timers: [], ws: { readyState: 1, bufferedAmount: 0, send: (frame) => frames.push(JSON.parse(frame)), close() {} } };
  service.activeSession = session;
  const sidecarUrl = 'http://127.0.0.1:34545/https/cdn.example/dash/index.mpd?sig=private-upstream-signature';
  assert.equal(service.sendPlaybackEvent(session, {
    type: 'playback_candidate', event_id: 'internal', sidecar_url: sidecarUrl, captured_at: '2026-12-01T12:00:00.000Z'
  }), true);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, 'playback_ready');
  assert.equal(frames[0].source, 'moviebox_streamrelay');
  assert.equal(frames[0].format, 'dash');
  assert.match(frames[0].url, /^http:\/\/localhost:3000\/playback\//);
  assert.doesNotMatch(JSON.stringify(frames[0]), /127\.0\.0\.1|34545|private-upstream-signature|internal/);
  const expiresIn = Date.parse(frames[0].expires_at) - Date.now();
  assert.ok(expiresIn > 2 * 60_000 && expiresIn <= 3 * 60_000, 'short capability expiry is renewed only through the owning terminal session');
});

test('terminal session cleanup stops its process monitor and revokes playback capabilities', (t) => {
  const service = new TerminalService();
  t.after(() => service.shutdown());
  let stopped = false;
  service.vlcMonitor.stopSession = (session) => { stopped = session === target; };
  const target = { finished: false, home: '/tmp/mbox-nonexistent-test-home', timers: [], pty: { kill() {} }, ws: { readyState: 3 } };
  service.activeSession = target;
  const link = service.playbackRelay.register(target, 'http://127.0.0.1:34545/https/cdn.example/a.mpd');
  assert.ok(link);
  service.finishSession(target, 'test_cleanup');
  assert.equal(stopped, true);
  assert.equal(service.activeSession, null);
  assert.equal(service.playbackRelay.records.size, 0);
  assert.equal(service.playbackRelay.lookup(new URL(link.url).pathname.split('/')[2]), null);
});
