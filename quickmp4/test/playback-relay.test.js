'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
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

test('playback leases renew only for their owning session and remain bounded by the lease window', () => {
  let now = 1_000;
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000', ttlMs: 10_000, now: () => now });
  const owner = { finished: false };
  const stranger = { finished: false };
  const link = relay.register(owner, 'http://127.0.0.1:34545/https/a.example/movie.mpd');
  assert.ok(link);
  now += 9_000;
  assert.equal(relay.renew(stranger, link.event_id), null);
  assert.equal(relay.renew(owner, 'another-event'), null);
  const renewed = relay.renew(owner, link.event_id);
  assert.equal(Date.parse(renewed.expires_at), now + 10_000);
  const capability = new URL(link.url).pathname.split('/')[2];
  now += 10_001;
  assert.equal(relay.lookup(capability), null, 'renewal grants one bounded interval, not a perpetual bearer token');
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

test('unknown, expired, wrong-host and unsafe methods never reach the sidecar', async () => {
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
  const renewed = await fetchThrough(relay, `http://localhost:3000/playback/${token}/renew`, { method: 'POST' });
  assert.equal(renewed.response.status, 200, 'the playback capability remains independent of terminal lifetime');
  assert.ok(JSON.parse(await renewed.body).expires_at);
  assert.ok(relay.lookup(token));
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

test('upstream HTTP 428 remains a 428 with safe response headers and no secret headers', async () => {
  const { relay, requests, respond } = mockUpstream();
  const session = { finished: false };
  const link = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/resource/h265/index.mpd?sig=private');
  const result = await fetchThrough(relay, `${link.url.replace('index.mpd', 'segment.mp4')}?sig=segment`, {
    headers: { range: 'bytes=0-99', cookie: 'private-cookie', authorization: 'private-auth' }
  });
  assert.equal(requests[0].options.path, '/https/cdn.example/resource/h265/segment.mp4?sig=segment');
  assert.equal(requests[0].options.headers.range, 'bytes=0-99');
  assert.equal(requests[0].options.headers.cookie, undefined);
  assert.equal(requests[0].options.headers.authorization, undefined);
  respond(requests[0], {
    statusCode: 428,
    headers: {
      'content-type': 'application/problem+json',
      'content-length': '15',
      'content-range': 'bytes 0-99/1000',
      'accept-ranges': 'bytes',
      'set-cookie': 'private-cookie',
      'www-authenticate': 'private-challenge'
    },
    body: '{"status":428}\n'
  });
  assert.equal(await result.body, '{"status":428}\n');
  assert.equal(result.response.status, 428, 'Quicktv must preserve the upstream failure status');
  assert.equal(result.response.headers['content-type'], 'application/problem+json');
  assert.equal(result.response.headers['content-range'], undefined, 'range metadata is only forwarded for valid 206/416 responses');
  assert.equal(result.response.headers['accept-ranges'], 'bytes');
  assert.equal(result.response.headers['set-cookie'], undefined);
  assert.equal(result.response.headers['www-authenticate'], undefined);
});

test('rewritten video initialization, video media and audio segments reach their authorized sidecar routes', async () => {
  const { relay, requests, respond } = mockUpstream();
  const session = { finished: false };
  const link = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/dash/manifest.mpd');
  const capabilityPrefix = link.url.slice(0, link.url.indexOf('/https/'));
  const notYetAuthorized = await fetchThrough(relay, `${capabilityPrefix}/https/cdn.example/resource/h265/1.mp4`);
  assert.equal(notYetAuthorized.response.status, 404);
  const manifestResult = await fetchThrough(relay, link.url);
  respond(requests[0], {
    headers: { 'content-type': 'application/dash+xml' },
    body: `<MPD><Period><AdaptationSet contentType="video"><Representation><BaseURL>http://127.0.0.1:34545/https/cdn.example/resource/</BaseURL><SegmentTemplate initialization="h265/init.mp4?sig=video-init" media="h265/$Number$.mp4?sig=video-segment"/></Representation></AdaptationSet><AdaptationSet contentType="audio"><Representation><SegmentTemplate initialization="audio/init.mp4?sig=audio-init" media="audio/$Number$.mp4?sig=audio-segment"/></Representation></AdaptationSet></Period></MPD>`
  });
  const rewritten = await manifestResult.body;
  assert.match(rewritten, new RegExp(`http://localhost:3000/playback/${new URL(link.url).pathname.split('/')[2]}/https/cdn.example/resource/`));
  assert.match(rewritten, /h265\/\$Number\$\.mp4\?sig=video-segment/);
  assert.match(rewritten, /audio\/\$Number\$\.mp4\?sig=audio-segment/);

  const requestsToCheck = [
    { path: 'resource/h265/init.mp4?sig=video-init', statusCode: 206, contentType: 'video/mp4', body: 'video-init' },
    { path: 'resource/h265/1.mp4?sig=video-segment', statusCode: 200, contentType: 'video/mp4', body: 'video-segment' },
    { path: 'resource/audio/1.mp4?sig=audio-segment', statusCode: 200, contentType: 'audio/mp4', body: 'audio-segment' }
  ];
  for (const [index, item] of requestsToCheck.entries()) {
    const result = await fetchThrough(relay, `${capabilityPrefix}/https/cdn.example/${item.path}`);
    const upstream = requests[index + 1];
    assert.equal(upstream.options.path, `/https/cdn.example/${item.path}`);
    respond(upstream, {
      statusCode: item.statusCode,
      headers: { 'content-type': item.contentType, ...(item.statusCode === 206 ? { 'content-range': 'bytes 0-9/100' } : {}) },
      body: item.body
    });
    assert.equal(result.response.status, item.statusCode);
    assert.equal(result.response.headers['content-type'], item.contentType);
    assert.equal(await result.body, item.body);
  }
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

test('real local StreamRelay requests honor full, open-ended, suffix and unsatisfiable byte ranges', async (t) => {
  const media = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  const sidecar = http.createServer((request, response) => {
    const header = request.headers.range;
    if (!header) {
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': media.length, 'accept-ranges': 'bytes' });
      if (request.method === 'HEAD') response.end();
      else response.end(media);
      return;
    }
    const match = header.match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (!match[1] && !match[2])) {
      response.writeHead(416, { 'content-range': `bytes */${media.length}` });
      response.end();
      return;
    }
    let start = match[1] ? Number(match[1]) : Math.max(0, media.length - Number(match[2]));
    let end = match[2] && match[1] ? Number(match[2]) : media.length - 1;
    if (start >= media.length || end < start) {
      response.writeHead(416, { 'content-range': `bytes */${media.length}` });
      response.end();
      return;
    }
    end = Math.min(end, media.length - 1);
    const body = media.subarray(start, end + 1);
    response.writeHead(206, {
      'content-type': 'video/mp4',
      'content-length': body.length,
      'content-range': `bytes ${start}-${end}/${media.length}`,
      'accept-ranges': 'bytes'
    });
    response.end(body);
  });
  sidecar.listen(0, '127.0.0.1');
  await new Promise((resolve) => sidecar.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => sidecar.close((error) => error ? reject(error) : resolve())));

  const relayServer = http.createServer((request, response) => relay.handle(request, response));
  relayServer.listen(0, '127.0.0.1');
  await new Promise((resolve) => relayServer.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => relayServer.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${relayServer.address().port}`;
  const relay = new PlaybackRelay({ origin });
  const link = relay.register(
    { finished: false },
    `http://127.0.0.1:${sidecar.address().port}/https/cdn.example/movie.mp4`
  );
  const fetchRange = (range) => fetch(link.url, { headers: range ? { range } : {} });

  const full = await fetchRange(null);
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), media);

  for (const [range, start, end] of [
    ['bytes=32-63', 32, 63],
    ['bytes=240-', 240, 255],
    ['bytes=-12', 244, 255]
  ]) {
    const partial = await fetchRange(range);
    assert.equal(partial.status, 206, range);
    assert.equal(partial.headers.get('accept-ranges'), 'bytes');
    assert.equal(partial.headers.get('content-range'), `bytes ${start}-${end}/${media.length}`);
    assert.equal(Number(partial.headers.get('content-length')), end - start + 1);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), media.subarray(start, end + 1));
  }

  const unsatisfiable = await fetchRange('bytes=999-');
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${media.length}`);
});

test('rejects malformed Content-Range and mismatched partial Content-Length metadata', async () => {
  for (const headers of [
    { 'content-range': 'bytes 100-199/150' },
    { 'content-range': 'bytes 100-105/1000', 'content-length': '5' }
  ]) {
    const { relay, link, requests } = setup();
    const pending = await fetchThrough(relay, link.url.replace('index.mpd', 'movie.m4s'), { headers: { range: 'bytes=100-199' } });
    const response = new PassThrough();
    response.statusCode = 206;
    response.headers = { 'content-type': 'video/mp4', ...headers };
    requests[0].emit('response', response);
    response.end('partial response');
    assert.equal(pending.response.status, 502);
    assert.match(await pending.body, /invalid byte-range metadata/i);
  }
});

test('rejects unregistered loopback references in MPDs and rejects invalid production origins', () => {
  const session = { finished: false };
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000' });
  const link = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/a.mpd');
  const record = [...relay.records.values()][0];
  assert.throws(() => rewriteDashManifest('<MPD><BaseURL>http://127.0.0.1:9999/https/cdn.example/a.m4s</BaseURL></MPD>', record), /unregistered local proxy/);
  assert.equal(configuredOrigin({ NODE_ENV: 'production' }), null);
  assert.throws(() => configuredOrigin({ NODE_ENV: 'production', PLAYBACK_PUBLIC_ORIGIN: 'http://runner.example' }), /HTTPS/);
  // Local Docker is served over http on loopback; that origin cannot expose a capability off-machine.
  assert.equal(configuredOrigin({ NODE_ENV: 'production', PLAYBACK_PUBLIC_ORIGIN: 'http://localhost:3000' }), 'http://localhost:3000');
  assert.equal(configuredOrigin({ NODE_ENV: 'production', PLAYBACK_PUBLIC_ORIGIN: 'http://127.0.0.1:3000' }), 'http://127.0.0.1:3000');
  relay.revokeSession(session);
  assert.ok(link);
});

test('sidecar errors become 502 responses and client disconnects abort upstream work', async () => {
  const failed = setup();
  const failure = await fetchThrough(failed.relay, failed.link.url);
  failed.requests[0].emit('error', new Error('sidecar connection refused'));
  assert.equal(failure.response.status, 502);
  assert.match(await failure.body, /Playback relay unavailable/);
  assert.ok(failed.relay.lookup(new URL(failed.link.url).pathname.split('/')[2]), 'an isolated upstream failure must not revoke the capability');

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

test('a direct public MP4 capture becomes one single-file capability with no open proxy', async () => {
  const { relay, requests, respond } = mockUpstream();
  const session = { finished: false };
  const signed = 'https://cdn.example/h265/movie.mp4?token=private-signature&expires=1';
  const link = relay.registerDirect(session, signed, { captured_at: '2026-12-01T12:00:00.000Z' });
  assert.ok(link);
  assert.equal(link.format, 'mp4');
  assert.match(link.url, /^http:\/\/localhost:3000\/playback\/[A-Za-z0-9_-]{43}\/h265\/movie\.mp4$/);
  assert.doesNotMatch(link.url, /private-signature/);

  const { response, body } = await fetchThrough(relay, link.url, { headers: { range: 'bytes=0-99', cookie: 'must-not-forward' } });
  assert.equal(requests[0].options.hostname, 'cdn.example');
  assert.equal(requests[0].options.path, '/h265/movie.mp4?token=private-signature&expires=1');
  assert.equal(requests[0].options.headers.range, 'bytes=0-99');
  assert.equal(requests[0].options.headers.cookie, undefined);
  assert.equal(typeof requests[0].options.lookup, 'function', 'direct targets are re-resolved through the public-address guard');
  respond(requests[0], { statusCode: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-99/1000' }, body: 'x'.repeat(100) });
  await body;
  assert.equal(response.status, 206);
  assert.equal(response.headers['content-type'], 'video/mp4');
  assert.equal(response.headers['cache-control'], 'private, no-store');

  const otherFile = await fetchThrough(relay, link.url.replace('movie.mp4', 'other.mp4'));
  assert.equal(otherFile.response.status, 404);
  assert.equal(requests.length, 1, 'the capability cannot fetch any other path');

  relay.revokeSession(session);
  assert.equal((await fetchThrough(relay, link.url)).response.status, 410);
});

test('Worker issuance is stateless for unsigned direct files and refuses signed or sidecar sources', async () => {
  const previousSecret = process.env.MEDIA_CAPABILITY_SECRET;
  const previousWorker = process.env.MEDIA_WORKER_URL;
  process.env.MEDIA_CAPABILITY_SECRET = 'test-worker-secret';
  process.env.MEDIA_WORKER_URL = 'https://worker.example';
  try {
    const relay = new PlaybackRelay({ origin: 'http://localhost:3000' });
    const session = { finished: false };
    const plain = relay.registerDirect(session, 'https://cdn.example/movie.mp4');
    assert.ok(plain);
    const issued = await relay.issueWorkerCapability(new URL(plain.url).pathname.split('/')[2]);
    assert.ok(issued);
    assert.match(issued.url, /^https:\/\/worker\.example\/media\/v1\./);

    const signed = relay.registerDirect(session, 'https://cdn.example/movie.mp4?token=private');
    assert.ok(signed);
    assert.equal(await relay.issueWorkerCapability(new URL(signed.url).pathname.split('/')[2]), null);

    const sidecar = relay.register(session, 'http://127.0.0.1:34545/https/cdn.example/movie.mpd');
    assert.ok(sidecar);
    assert.equal(await relay.issueWorkerCapability(new URL(sidecar.url).pathname.split('/')[2]), null);
  } finally {
    if (previousSecret === undefined) delete process.env.MEDIA_CAPABILITY_SECRET;
    else process.env.MEDIA_CAPABILITY_SECRET = previousSecret;
    if (previousWorker === undefined) delete process.env.MEDIA_WORKER_URL;
    else process.env.MEDIA_WORKER_URL = previousWorker;
  }
});

test('direct capabilities refuse manifests, local targets and credentials', () => {
  const relay = new PlaybackRelay({ origin: 'http://localhost:3000' });
  const session = { finished: false };
  for (const url of [
    'https://cdn.example/dash/movie.mpd',
    'https://cdn.example/live/index.m3u8',
    'http://127.0.0.1:34545/https/cdn.example/movie.mp4',
    'http://10.0.0.2/movie.mp4',
    'http://localhost/movie.mp4',
    'https://user:pass@cdn.example/movie.mp4',
    'javascript:alert(1)',
    'not a url'
  ]) assert.equal(relay.registerDirect(session, url), null, url);
  assert.equal(relay.records.size, 0);
});

test('direct upstream redirects are rejected without forwarding a signed Location header', async () => {
  const { relay, requests, respond } = mockUpstream();
  const session = { finished: false };
  const link = relay.registerDirect(session, 'https://cdn.example/movie.mp4?sig=secret');
  const result = await fetchThrough(relay, link.url);
  respond(requests[0], { statusCode: 302, headers: { location: 'https://other.example/movie.mp4?sig=redirect-secret' } });
  const body = await result.body;
  assert.equal(result.response.status, 502);
  assert.doesNotMatch(JSON.stringify(result.response.headers), /other\.example|redirect-secret/);
  assert.match(body, /redirected upstream/);
});

test('opt-in playback diagnostics omit signed URLs, query secrets, authorization challenges and referrer values', async () => {
  const logs = [];
  const relay = new PlaybackRelay({
    origin: 'http://localhost:3000',
    debug: true,
    logger: {
      info: (...args) => logs.push(args),
      warn: (...args) => logs.push(args)
    },
    httpRequest: () => { throw new Error('not used'); }
  });
  const session = { finished: false };
  const link = relay.registerDirect(session, 'https://cdn.example/movie.mp4?token=signed-secret');
  const record = [...relay.records.values()][0];
  assert.ok(link);
  const response = new PassThrough();
  response.statusCode = 403;
  response.headers = {
    'content-type': 'text/plain',
    'www-authenticate': 'Bearer private-challenge'
  };
  relay.logUpstreamFailure(record, response, {
    'user-agent': 'VLC/3.0',
    referer: 'https://origin.example/watch?sig=referrer-secret',
    range: 'bytes=0-10'
  });
  response.end('denied https://cdn.example/movie.mp4?signature=body-secret');
  await new Promise((resolve) => response.once('end', resolve));
  const serialized = JSON.stringify(logs);
  assert.doesNotMatch(serialized, /signed-secret|referrer-secret|private-challenge|body-secret|https:\/\/cdn\.example\/movie\.mp4/);
  assert.match(serialized, /session_created/);
  assert.match(serialized, /upstream refused direct fetch/);
  assert.match(serialized, /\.mp4/);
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
