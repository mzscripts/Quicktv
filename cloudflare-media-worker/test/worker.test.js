import assert from 'node:assert/strict';
import test from 'node:test';
import {
  issueCapability,
  verifyCapability,
  rewriteManifest,
  handleMediaRequest,
  canonicalResource,
  parseUpstreamAllowlist
} from '../src/index.js';

const SECRET = 'test-worker-secret';

test('signed capabilities validate and reject expiry and tampering', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/dash/movie.mpd',
    basePath: '/dash',
    resourceMode: 'manifest-resources',
    scope: 'explicit-resources',
    resources: ['/dash/movie.mpd'],
    expSeconds: 200,
    secret: SECRET
  });
  assert.ok(await verifyCapability(token, SECRET, 199_000));
  assert.equal(await verifyCapability(token, 'wrong-secret', 100_000), null);
  assert.equal(await verifyCapability(`${token}changed`, SECRET, 100_000), null);
  assert.equal(await verifyCapability(token, SECRET, 200_000), null);
});

test('worker forwards ranges and streams response bodies without forwarding private headers', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/movie.mp4',
    resourceMode: 'single',
    basePath: '/',
    expSeconds: 200,
    secret: SECRET
  });
  const originalFetch = globalThis.fetch;
  let upstreamOptions;
  globalThis.fetch = async (url, options) => {
    upstreamOptions = options;
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-length': '4',
        'content-range': 'bytes 10-13/100',
        'accept-ranges': 'bytes',
        'set-cookie': 'private'
      }
    });
  };
  try {
    const response = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mp4`, {
      headers: { range: 'bytes=10-13', authorization: 'browser-secret' }
    }), {
      MEDIA_CAPABILITY_SECRET: SECRET,
      UPSTREAM_ALLOWED_ORIGINS: '["https://cdn.example"]',
      UPSTREAM_AUTHORIZATION: 'Bearer private'
    }, () => 100_000);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), 'bytes 10-13/100');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(upstreamOptions.headers.get('range'), 'bytes=10-13');
    assert.equal(upstreamOptions.headers.get('authorization'), 'Bearer private');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('manifest rewriting is XML-safe, relative, and capability-scoped', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/dash/movie.mpd',
    basePath: '/dash',
    resourceMode: 'manifest-resources',
    scope: 'explicit-resources',
    resources: ['/dash/movie.mpd', '/dash/assets/init.mp4', '/dash/assets/chunk-$Number$.m4s', '/dash/audio.m4s'],
    expSeconds: 200,
    secret: SECRET
  });
  const payload = await verifyCapability(token, SECRET, 100_000);
  const xml = '<MPD><Period><BaseURL>assets/</BaseURL><AdaptationSet>' +
    '<Representation><SegmentTemplate initialization="init.mp4" media="chunk-$Number$.m4s"/>' +
    '<SegmentList><SegmentURL media="audio.m4s"/></SegmentList></Representation>' +
    '</AdaptationSet></Period></MPD>';
  const output = rewriteManifest(xml, 'https://worker.example', token, payload);
  assert.match(output, /https:\/\/worker\.example\/media\/v1\./);
  assert.match(output, /init\.mp4/);
  assert.match(output, /chunk-\$Number\$\.m4s/);
  assert.doesNotMatch(output, /https:\/\/cdn\.example/);
});

test('canonical resources reject traversal, backslashes, null bytes and encoded traversal', () => {
  for (const value of [
    '/../secret',
    '/dash/../../secret',
    '/dash/%2e%2e/secret',
    '/dash/%252e%252e%252fsecret',
    '/dash\\secret',
    '/dash/\u0000secret',
    '//evil.example/secret'
  ]) assert.equal(canonicalResource(value), null, value);
  assert.equal(canonicalResource('/dash/audio/./segment.m4s'), '/dash/audio/segment.m4s');
});

test('synthetic DASH flow serves manifest, init, video, audio and subtitle resources', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/dash/movie.mpd',
    basePath: '/dash',
    resourceMode: 'manifest-resources',
    scope: 'explicit-resources',
    resources: ['/dash/movie.mpd', '/dash/video/init.mp4', '/dash/video/$Number$.m4s', '/dash/video/1.m4s', '/dash/video/2.m4s', '/dash/audio/init.mp4', '/dash/audio/$Number$.m4s', '/dash/audio/1.m4s'],
    expSeconds: 2000,
    secret: SECRET
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.pathname === '/dash/movie.mpd') {
      return new Response(`<MPD><Period><AdaptationSet contentType="video"><Representation><BaseURL>video/</BaseURL><SegmentTemplate initialization="init.mp4" media="$Number$.m4s"/></Representation></AdaptationSet><AdaptationSet contentType="audio"><Representation><BaseURL>audio/</BaseURL><SegmentTemplate initialization="init.mp4" media="$Number$.m4s"/></Representation></AdaptationSet></Period></MPD>`, {
        status: 200,
        headers: { 'content-type': 'application/dash+xml' }
      });
    }
    if (url.pathname.startsWith('/dash/') && (url.pathname.endsWith('.m4s') || url.pathname.endsWith('.mp4'))) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } });
    }
    return new Response('not found', { status: 404 });
  };
  try {
    const env = { MEDIA_CAPABILITY_SECRET: SECRET, UPSTREAM_ALLOWED_ORIGINS: '["https://cdn.example"]' };
    const manifest = await handleMediaRequest(new Request(`https://worker.example/media/${token}/dash/movie.mpd`), env, () => 100_000);
    assert.equal(manifest.status, 200);
    const xml = await manifest.text();
    assert.match(xml, /init\.mp4/);
    assert.match(xml, /\$Number\$\.m4s/);
    assert.doesNotMatch(xml, /https:\/\/cdn\.example/);

    for (const resource of ['/dash/video/init.mp4', '/dash/video/1.m4s', '/dash/video/2.m4s', '/dash/audio/init.mp4', '/dash/audio/1.m4s']) {
      const response = await handleMediaRequest(new Request(`https://worker.example/media/${token}${resource}`), env, () => 100_000);
      assert.equal(response.status, 200, resource);
    }
    for (const resource of ['/private/movie.mp4', '/dash/%2e%2e/private/movie.mp4', '/other/movie.m4s']) {
      const response = await handleMediaRequest(new Request(`https://worker.example/media/${token}${resource}`), env, () => 100_000);
      assert.equal([403, 404].includes(response.status), true, resource);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('range edge statuses preserve upstream semantics', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/movie.mp4',
    resourceMode: 'single',
    basePath: '/',
    expSeconds: 200,
    secret: SECRET
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (options.headers.get('range') === 'bytes=999-') {
      return new Response(null, { status: 416, headers: { 'content-range': 'bytes */100' } });
    }
    return new Response(new Uint8Array([1]), { status: 206, headers: { 'content-range': 'bytes 0-0/100', 'content-length': '1' } });
  };
  try {
    const env = { MEDIA_CAPABILITY_SECRET: SECRET, UPSTREAM_ALLOWED_ORIGINS: '["https://cdn.example"]' };
    const partial = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mp4`, { headers: { range: 'bytes=0-0' } }), env, () => 100_000);
    assert.equal(partial.status, 206);
    const unsatisfiable = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mp4`, { headers: { range: 'bytes=999-' } }), env, () => 100_000);
    assert.equal(unsatisfiable.status, 416);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('upstream allowlist fails closed and rejects private origins', () => {
  assert.equal(parseUpstreamAllowlist(undefined, {}), null);
  assert.equal(parseUpstreamAllowlist('', {}), null);
  assert.equal(parseUpstreamAllowlist('not-json', {}), null);
  assert.equal(parseUpstreamAllowlist('[]', {}), null);
  assert.equal(parseUpstreamAllowlist('["http://cdn.example"]', {}), null);
  assert.equal(parseUpstreamAllowlist('["https://127.0.0.1"]', {}), null);
  assert.ok(parseUpstreamAllowlist('["https://cdn.example"]', {}));
  assert.ok(parseUpstreamAllowlist('["http://localhost"]', { ALLOW_HTTP_TEST_ORIGINS: '1' }));
});

test('missing allowlist and CORS origin are consistent on every error path', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/movie.mp4',
    resourceMode: 'single',
    expSeconds: 200,
    secret: SECRET
  });
  const env = {
    MEDIA_CAPABILITY_SECRET: SECRET,
    CORS_ALLOWED_ORIGIN: 'https://quicktv.example'
  };
  const response = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mp4`, {
    headers: { origin: 'https://quicktv.example' }
  }), env, () => 100_000);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://quicktv.example');

  const preflight = await handleMediaRequest(new Request('https://worker.example/media/v1.invalid.invalid.invalid', {
    method: 'OPTIONS',
    headers: { origin: 'https://quicktv.example' }
  }), env, () => 100_000);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
});

test('manifest reading rejects chunked oversized and invalid UTF-8 bodies', async () => {
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/movie.mpd',
    resourceMode: 'manifest-resources',
    scope: 'explicit-resources',
    resources: ['/movie.mpd'],
    expSeconds: 200,
    secret: SECRET
  });
  const env = {
    MEDIA_CAPABILITY_SECRET: SECRET,
    UPSTREAM_ALLOWED_ORIGINS: '["https://cdn.example"]',
    CORS_ALLOWED_ORIGIN: 'https://quicktv.example'
  };
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024 * 1024 + 1));
        controller.close();
      }
    }), { status: 200, headers: { 'content-type': 'application/dash+xml' } });
    const oversized = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mpd`, {
      headers: { origin: 'https://quicktv.example' }
    }), env, () => 100_000);
    assert.equal(oversized.status, 413);

    globalThis.fetch = async () => new Response(new Uint8Array([0xff, 0xfe]), {
      status: 200,
      headers: { 'content-type': 'application/dash+xml' }
    });
    const invalid = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.mpd`), env, () => 100_000);
    assert.equal(invalid.status, 422);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('large logical response streams incrementally and downstream cancellation reaches upstream', async () => {
  const logicalBytes = 4.5 * 1024 ** 3;
  const token = await issueCapability({
    sid: 'session-1',
    origin: 'https://cdn.example',
    manifestPath: '/movie.bin',
    resourceMode: 'single',
    expSeconds: 200,
    secret: SECRET
  });
  const originalFetch = globalThis.fetch;
  let upstreamCancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(64 * 1024));
    },
    cancel() { upstreamCancelled = true; }
  }), {
    status: 206,
    headers: {
      'content-length': '1024',
      'content-range': `bytes 0-1023/${logicalBytes}`,
      'accept-ranges': 'bytes'
    }
  });
  try {
    const env = { MEDIA_CAPABILITY_SECRET: SECRET, UPSTREAM_ALLOWED_ORIGINS: '["https://cdn.example"]' };
    const response = await handleMediaRequest(new Request(`https://worker.example/media/${token}/movie.bin`, {
      headers: { range: 'bytes=0-1023' }
    }), env, () => 100_000);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes 0-1023/${logicalBytes}`);
    await response.body.cancel('client disconnected');
    assert.equal(upstreamCancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
