'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const { PlaybackRelay, configuredOrigin, parseSidecarUrl, rewriteDashManifest } = require('../src/terminal/playback-relay');

function responseSink() {
  const response = new PassThrough();
  response.status = null;
  response.headers = null;
  response.headersSent = false;
  response.writeHead = (status, headers = {}) => {
    response.status = status; response.headers = headers; response.headersSent = true;
    return response;
  };
  response.body = new Promise((resolve) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    response.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  return response;
}

function mockUpstream() {
  const requests = [];
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000', httpRequest: (options) => {
    const request = new EventEmitter();
    request.options = options;
    request.timeout = null;
    request.setTimeout = (_timeout, callback) => { request.timeout = callback; };
    request.end = () => {};
    request.destroy = (error) => { request.destroyed = true; if (error) request.emit('error', error); };
    requests.push(request);
    return request;
  }});
  const respond = (request, { statusCode = 200, headers = {}, body = '' } = {}) => {
    const stream = new PassThrough();
    stream.statusCode = statusCode;
    stream.headers = headers;
    stream.destroyedByTest = false;
    const destroy = stream.destroy.bind(stream);
    stream.destroy = (error) => { stream.destroyedByTest = true; return destroy(error); };
    request.emit('response', stream);
    if (body) stream.write(body);
    stream.end();
    return stream;
  };
  return { relay, requests, respond };
}

function setup(options = {}) {
  const mocked = mockUpstream();
  const session = { finished: false };
  const sidecar = 'http://127.0.0.1:34545/https/cdn.example/dash/movie/index.mpd?sig=private-upstream-signature';
  const link = mocked.relay.register(session, sidecar, { captured_at: '2026-12-01T12:00:00.000Z' });
  return { ...mocked, session, sidecar, link, ...options };
}

function pathOf(link) { return new URL(link.url).pathname; }

async function fetchThrough(relay, url, { method = 'GET', headers = {} } = {}) {
  const request = { url: `${new URL(url).pathname}${new URL(url).search}`, method, headers };
  const response = responseSink();
  await relay.handle(request, response);
  return { request, response, body: response.body };
}

test('capabilities are random, digest-indexed, session-owned, expire, and revoke on cleanup', () => {
  let now = 1_000;
  const revoked = [];
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000', ttlMs: 10_000, now: () => now, onRevoke: (_session, event) => revoked.push(event) });
  const sessionA = { finished: false }; const sessionB = { finished: false };
  const a = relay.register(sessionA, 'http://127.0.0.1:34545/https/a.example/x.mpd');
  const b = relay.register(sessionB, 'http://127.0.0.1:34546/https/b.example/y.mpd');
  assert.ok(a && b);
  assert.notEqual(a.url, b.url);
  assert.match(a.url, /^http:\/\/localhost:3000\/playback\/[A-Za-z0-9_-]{43}\//);
  assert.doesNotMatch(a.url, /127\.0\.0\.1|34545|private-upstream/);
  assert.equal(relay.records.size, 2);
  relay.revokeSession(sessionA);
  assert.equal(relay.lookup(new URL(a.url).pathname.split('/')[2]), null);
  assert.ok(relay.lookup(new URL(b.url).pathname.split('/')[2]));
  assert.equal(revoked[0].reason, 'session_ended');
  now += 10_001;
  assert.equal(relay.lookup(new URL(b.url).pathname.split('/')[2]), null);
  assert.equal(relay.records.size, 0);
  assert.equal(revoked[1].reason, 'expired');
});

test('only a loopback MovieBox sidecar with its HTTP media route can register', () => {
  assert.deepEqual(parseSidecarUrl('http://127.0.0.1:34545/https/cdn.example/movie.mpd'), {
    port: 34545, route: '/https/cdn.example/movie.mpd', search: '', targetAuthority: 'cdn.example', targetScheme: 'https'
  });
  for (const invalid of [
    'http://10.0.0.2:34545/https/cdn.example/a.mpd',
    'http://127.0.0.1/https/cdn.example/a.mpd',
    'http://127.0.0.1:34545/proxy?url=https://evil.test/a.mpd',
    'http://user@127.0.0.1:34545/https/cdn.example/a.mpd',
    'https://127.0.0.1:34545/https/cdn.example/a.mpd'
  ]) assert.equal(parseSidecarUrl(invalid), null, invalid);
});

test('unknown, expired, ended-session, wrong-host and unsafe methods never reach the sidecar', async () => {
  const { relay, link, session, requests } = setup();
  const token = new URL(link.url).pathname.split('/')[2];
  const unknown = await fetchThrough(relay, `http://localhost:3000/playback/${'x'.repeat(43)}/https/cdn.example/a.mpd`);
  assert.equal(unknown.response.status, 410);
  const wrongHost = await fetchThrough(relay, `${link.url.replace('/https/cdn.example/', '/https/evil.example/')}`);
  assert.equal(wrongHost.response.status, 404);
  const wrongPath = await fetchThrough(relay, `${link.url.replace('/dash/movie/index.mpd', '/private/other.mp4')}`);
  assert.equal(wrongPath.response.status, 404);
  const badMethod = await fetchThrough(relay, link.url, { method: 'POST' });
  assert.equal(badMethod.response.status, 405);
  assert.equal(requests.length, 0);
  session.finished = true;
  const ended = await fetchThrough(relay, link.url);
  assert.equal(ended.response.status, 410);
  assert.equal(relay.lookup(token), null);
});

test('forwards DASH requests to the exact local sidecar and rewrites absolute segment and initialization URLs', async () => {
  const { relay, link, requests, respond } = setup();
  const { response, body } = await fetchThrough(relay, link.url, { headers: { range: 'bytes=0-1023', cookie: 'must-not-forward', authorization: 'must-not-forward' } });
  const upstream = requests[0];
  assert.equal(upstream.options.host, '127.0.0.1');
  assert.equal(upstream.options.port, 34545);
  assert.equal(upstream.options.path, '/https/cdn.example/dash/movie/index.mpd?sig=private-upstream-signature');
  assert.equal(upstream.options.method, 'GET');
  assert.equal(upstream.options.headers.range, 'bytes=0-1023');
  assert.equal(upstream.options.headers.cookie, undefined);
  assert.equal(upstream.options.headers.authorization, undefined);
  const local = 'http://127.0.0.1:34545';
  const manifest = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Representation id="v"><BaseURL>${local}/https/cdn.example/dash/movie/</BaseURL><SegmentTemplate initialization="${local}/https/cdn.example/dash/movie/init.m4s?sig=seg-secret" media="${local}/https/cdn.example/dash/movie/chunk-$Number$.m4s?sig=seg-secret"/></Representation><Representation id="a"><SegmentURL media="relative-audio.m4s"/></Representation></AdaptationSet></Period></MPD>`;
  respond(upstream, { headers: { 'content-type': 'application/dash+xml' }, body: manifest });
  const output = await body;
  assert.equal(response.status, 200);
  assert.equal(response.headers['content-type'], 'application/dash+xml');
  assert.match(output, new RegExp(`http://localhost:3000/playback/${new URL(link.url).pathname.split('/')[2]}/https/cdn.example/dash/movie/init.m4s`));
  assert.match(output, /media="relative-audio\.m4s"/);
  assert.doesNotMatch(output, /127\.0\.0\.1:34545/);
  assert.match(output, /sig=seg-secret/);
});

test('relative manifest references remain capability-scoped and subtitle sidecar routes are learned from XML', async () => {
  const { relay, link, requests, respond } = setup();
  const result = await fetchThrough(relay, link.url);
  const encodedSubtitle = 'https%3A%2F%2Fsubs.example%2Fmovie.vtt%3Fauth%3Dx';
  respond(requests[0], {
    headers: { 'content-type': 'application/xml' },
    body: `<MPD><Period><BaseURL>http://127.0.0.1:34545/sub/${encodedSubtitle}</BaseURL><Representation><SegmentTemplate initialization="init-$RepresentationID$.m4s" media="chunk-$Number$.m4s"/><SegmentURL media="../audio/chunk-1.m4s"/></Representation></Period></MPD>`
  });
  const output = await result.body;
  assert.match(output, new RegExp(`http://localhost:3000/playback/${new URL(link.url).pathname.split('/')[2]}/sub/${encodedSubtitle}`));
  assert.match(output, /initialization="init-\$RepresentationID\$\.m4s"/);
  assert.match(output, /media="chunk-\$Number\$\.m4s"/);
  assert.match(output, /media="\.\.\/audio\/chunk-1\.m4s"/);
  const relativeTarget = await fetchThrough(relay, link.url.replace('movie/index.mpd', 'audio/chunk-1.m4s'));
  assert.equal(requests.length, 2);
  assert.equal(requests[1].options.path, '/https/cdn.example/dash/audio/chunk-1.m4s');
  respond(requests[1], { headers: { 'content-type': 'video/iso.segment' }, body: 'audio segment' });
  assert.equal(await relativeTarget.body, 'audio segment');
  const subPath = `/playback/${new URL(link.url).pathname.split('/')[2]}/sub/${encodedSubtitle}`;
  const subReq = { url: subPath, method: 'GET', headers: {} };
  const response = responseSink();
  await relay.handle(subReq, response);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].options.path, `/sub/${encodedSubtitle}`);
  respond(requests[2], { headers: { 'content-type': 'text/vtt' }, body: 'WEBVTT' });
  assert.equal(await response.body, 'WEBVTT');
});

test('forwards HEAD and Range response headers and streams media chunks without buffering', async () => {
  const { relay, link, requests, respond } = setup();
  const mediaUrl = link.url.replace('index.mpd', 'movie.m4s');
  const result = await fetchThrough(relay, mediaUrl, { headers: { range: 'bytes=100-199', 'if-range': 'tag-1' } });
  assert.equal(requests[0].options.headers.range, 'bytes=100-199');
  assert.equal(requests[0].options.headers['if-range'], 'tag-1');
  const stream = new PassThrough(); stream.statusCode = 206; stream.headers = {
    'content-type': 'video/iso.segment', 'content-length': '6', 'content-range': 'bytes 100-105/1000',
    'accept-ranges': 'bytes', etag: '"abc"', 'set-cookie': 'must-not-forward'
  };
  requests[0].emit('response', stream);
  assert.equal(result.response.status, 206);
  assert.equal(result.response.headers['content-range'], 'bytes 100-105/1000');
  assert.equal(result.response.headers.etag, '"abc"');
  assert.equal(result.response.headers['set-cookie'], undefined);
  let firstChunkSeen = false;
  result.response.on('data', () => { firstChunkSeen = true; });
  stream.write(Buffer.alloc(32 * 1024, 1));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(firstChunkSeen, true, 'body is piped to the client before sidecar finishes');
  stream.end(Buffer.alloc(32 * 1024, 2));
  const received = await result.body;
  assert.equal(Buffer.byteLength(received), 64 * 1024);

  const head = await fetchThrough(relay, mediaUrl, { method: 'HEAD' });
  assert.equal(requests[1].options.method, 'HEAD');
  respond(requests[1], { statusCode: 200, headers: { 'content-type': 'video/mp4', 'content-length': '123' } });
  assert.equal(await head.body, '');
});

test('rejects unregistered loopback references in MPDs and rejects invalid production origins', () => {
  const session = { finished: false };
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000' });
  const link = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/a.mpd');
  const record = [...relay.records.values()][0];
  assert.throws(() => rewriteDashManifest('<MPD><BaseURL>http://127.0.0.1:9999/https/cdn.example/a.m4s</BaseURL></MPD>', record), /unregistered local proxy/);
  assert.equal(configuredOrigin({ NODE_ENV: 'production' }), null);
  assert.throws(() => configuredOrigin({ NODE_ENV: 'production', PLAYBACK_PUBLIC_ORIGIN: 'http://runner.example' }), /HTTPS/);
  relay.revokeSession(session);
  assert.ok(link);
});

test('sidecar errors become 502 responses and client disconnects abort upstream work', async () => {
  const failed = setup();
  const failure = await fetchThrough(failed.relay, failed.link.url);
  failed.requests[0].emit('error', new Error('sidecar connection refused'));
  assert.equal(failure.response.status, 502);
  assert.match(await failure.body, /Playback relay unavailable/);
  assert.equal(failed.relay.records.size, 0);

  const disconnected = setup();
  const result = await fetchThrough(disconnected.relay, disconnected.link.url);
  result.response.destroy();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disconnected.requests[0].destroyed, true);
  assert.equal(disconnected.relay.activeRequests, 0);
});

test('capability concurrency is bounded without crossing sidecar ports', async () => {
  const { relay, session, requests, link } = setup();
  const links = [link];
  for (let index = 1; index < 3; index += 1) links.push(relay.register(session, `http://127.0.0.1:${34545 + index}/https/cdn.example/dash/movie/index.mpd`));
  const results = [];
  for (let index = 0; index < 25; index += 1) {
    results.push(await fetchThrough(relay, link.url.replace('index.mpd', `chunk-${index}.m4s`)));
  }
  assert.equal(requests.length, 24);
  assert.equal(results[24].response.status, 429);
  for (const active of links.slice(1)) {
    const result = await fetchThrough(relay, active.url.replace('index.mpd', 'one.m4s'));
    assert.equal(result.response.status, null);
  }
  assert.equal(new Set(requests.map((request) => request.options.port)).size, 3);
});

test('valid relay requests refresh activity for the owning terminal session', async () => {
  const { relay, link, requests } = setup();
  let activity = 0;
  relay.onActivity = () => { activity += 1; };
  const pending = await fetchThrough(relay, link.url);
  assert.equal(activity, 1);
  requests[0].emit('error', new Error('close test request'));
  await pending.body;
});
