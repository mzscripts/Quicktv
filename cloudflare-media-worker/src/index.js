const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 64;
const MAX_REDIRECTS = 3;
let activeRequests = 0;

function base64UrlDecode(value) {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) throw new Error('Invalid base64url');
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  if (typeof atob === 'function') return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  if (typeof btoa === 'function') return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return Buffer.from(binary, 'binary').toString('base64url');
}

async function aesKey(secret) {
  const derived = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const material = new Uint8Array(await crypto.subtle.sign('HMAC', derived, textEncoder.encode('quicktv-worker-aes-key')));
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export function canonicalResource(value) {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('/') ||
      value.includes('\0') || value.includes('\\') || value.startsWith('//')) return null;
  let decoded = value;
  for (let index = 0; index < 3; index += 1) {
    try { decoded = decodeURIComponent(decoded); } catch { return null; }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
  }
  if (!decoded.startsWith('/') || decoded.startsWith('//')) return null;
  const withoutQuery = decoded.split('?', 1)[0];
  const segments = [];
  for (const segment of withoutQuery.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return null;
    segments.push(segment);
  }
  const canonical = `/${segments.join('/')}`;
  if (canonical.includes('/../') || canonical.endsWith('/..')) return null;
  return canonical;
}

function canonicalBasePath(value) {
  if (typeof value !== 'string') return null;
  const canonical = canonicalResource(value);
  if (!canonical) return null;
  return canonical === '/' ? '/' : canonical.replace(/\/+$/, '');
}

function insideBasePath(resource, basePath) {
  if (basePath === '/') return resource.startsWith('/');
  return resource === basePath || resource.startsWith(`${basePath}/`);
}

export function parseUpstreamAllowlist(value, env = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let entries;
  try { entries = JSON.parse(value); } catch { return null; }
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const origins = new Set();
  for (const entry of entries) {
    if (typeof entry !== 'string') return null;
    let origin;
    try { origin = new URL(entry); } catch { return null; }
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) return null;
    if (origin.protocol !== 'https:' && !(env.ALLOW_HTTP_TEST_ORIGINS === '1' && origin.hostname === 'localhost')) return null;
    if (origin.hostname === 'localhost' || origin.hostname === '127.0.0.1' || origin.hostname === '::1' ||
        origin.hostname === '169.254.169.254' || origin.hostname.startsWith('10.') ||
        /^172\.(?:1[6-9]|2\d|3[01])\./.test(origin.hostname) || /^192\.168\./.test(origin.hostname)) {
      if (env.ALLOW_HTTP_TEST_ORIGINS !== '1') return null;
    }
    origins.add(origin.origin);
  }
  return origins;
}

export async function verifyCapability(token, secret, now = Date.now()) {
  if (typeof token !== 'string' || typeof secret !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  let nonce;
  let ciphertext;
  let signature;
  try {
    nonce = base64UrlDecode(parts[1]);
    ciphertext = base64UrlDecode(parts[2]);
    signature = base64UrlDecode(parts[3]);
  } catch {
    return null;
  }
  if (nonce.length !== 12) return null;
  const signed = textEncoder.encode(`${parts[1]}.${parts[2]}`);
  let valid;
  try {
    valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), signature, signed);
  } catch {
    return null;
  }
  if (!valid) return null;
  let payload;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await aesKey(secret), ciphertext);
    payload = JSON.parse(textDecoder.decode(plain));
  } catch {
    return null;
  }
  if (!payload || typeof payload.sid !== 'string' || !Number.isInteger(payload.exp) ||
      payload.exp <= Math.floor(now / 1000) || !Array.isArray(payload.ops) ||
      !payload.ops.includes('read')) return null;
  if (typeof payload.origin !== 'string' || typeof payload.manifestPath !== 'string') return null;
  if (!['single', 'path-prefix', 'manifest-resources'].includes(payload.resourceMode)) return null;
  if (payload.resourceMode === 'manifest-resources' &&
      (payload.scope !== 'explicit-resources' || !Array.isArray(payload.resources) || payload.resources.length === 0)) return null;
  if (payload.resourceMode === 'path-prefix' &&
      (payload.scope !== 'explicit-directory' || typeof payload.basePath !== 'string')) return null;
  const manifestPath = canonicalResource(payload.manifestPath);
  const basePath = canonicalBasePath(payload.basePath || (manifestPath ? manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) : null));
  if (!manifestPath || !basePath) return null;
  let origin;
  try { origin = new URL(payload.origin); } catch { return null; }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      origin.search || origin.hash) return null;
  payload.origin = origin.origin;
  payload.manifestPath = manifestPath;
  payload.basePath = basePath;
  if (payload.resources && Array.isArray(payload.resources)) {
    const normalized = payload.resources.map(canonicalResource);
    if (normalized.some((item) => item === null)) return null;
    payload.resources = normalized;
  } else payload.resources = [];
  return payload;
}

export async function issueCapability({
  sid, origin, manifestPath, resourceMode = 'manifest-resources',
  basePath, resources = [], scope, expSeconds, secret, ops = ['read']
}) {
  if (!secret || typeof sid !== 'string' || !Number.isInteger(expSeconds) ||
      typeof origin !== 'string' || typeof manifestPath !== 'string') throw new Error('Invalid capability');
  let source;
  try { source = new URL(origin); } catch { throw new Error('Invalid capability origin'); }
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) throw new Error('Invalid capability origin');
  const manifest = canonicalResource(manifestPath);
  const base = canonicalBasePath(basePath || manifest?.slice(0, manifest.lastIndexOf('/') + 1));
  if (!manifest || !base) throw new Error('Invalid capability resource');
  if (resourceMode === 'single') {
    if (resources.length > 1) throw new Error('Invalid single-resource capability');
  }
  if (resourceMode === 'manifest-resources') {
    if (scope !== 'explicit-resources' || resources.length === 0) throw new Error('Manifest resources require an explicit resource list');
  }
  if (resourceMode === 'path-prefix') {
    if (scope !== 'explicit-directory') throw new Error('Directory scope requires an explicit directory scope');
  }
  const normalizedResources = resources.map(canonicalResource).filter(Boolean);
  if (normalizedResources.length !== resources.length) throw new Error('Invalid capability resource');
  const payload = {
    sid, origin: source.origin, manifestPath: manifest, basePath: base,
    resourceMode, scope: scope || (resourceMode === 'manifest-resources' ? 'explicit-resources' : resourceMode === 'path-prefix' ? 'explicit-directory' : 'exact'), resources: normalizedResources, exp: expSeconds, ops
  };
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plain = textEncoder.encode(JSON.stringify(payload));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await aesKey(secret), plain));
  const nonceText = base64UrlEncode(nonce);
  const ciphertextText = base64UrlEncode(ciphertext);
  const key = await hmacKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, textEncoder.encode(`${nonceText}.${ciphertextText}`)));
  return `v1.${nonceText}.${ciphertextText}.${base64UrlEncode(signature)}`;
}

function authorizeResource(payload, resource) {
  const canonical = canonicalResource(resource);
  if (!canonical) return false;
  if (payload.resourceMode === 'single') return canonical === payload.manifestPath;
  if (payload.resourceMode === 'manifest-resources') {
    return payload.resources.includes(canonical);
  }
  return payload.resourceMode === 'path-prefix' && insideBasePath(canonical, payload.basePath);
}

export function rewriteManifest(xml, workerOrigin, token, payload) {
  if (typeof xml !== 'string' || xml.length > MAX_MANIFEST_BYTES) throw new Error('DASH manifest too large');
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) throw new Error('DASH manifest document types are not supported');
  const manifestPath = payload.manifestPath;
  const manifestDirectory = manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) || '/';
  let directory = manifestDirectory;
  const adaptationIndex = xml.search(/<(?:AdaptationSet|Representation)\b/i);
  const inheritedPrefix = adaptationIndex >= 0 ? xml.slice(0, adaptationIndex) : xml;
  const baseUrlMatch = inheritedPrefix.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i);
  if (baseUrlMatch) {
    try {
      const resolved = new URL(baseUrlMatch[1].trim(), new URL(directory, payload.origin).href);
      if (resolved.origin === payload.origin) directory = resolved.pathname.endsWith('/') ? resolved.pathname : `${resolved.pathname}/`;
    } catch {}
  }
  const prefix = `${workerOrigin}/media/${token}`;

  const resolveResource = (value, baseDirectory = directory) => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
      try {
        const absolute = new URL(trimmed);
        if (absolute.origin !== payload.origin) return null;
        return `${absolute.pathname}${absolute.search}`;
      } catch {
        return null;
      }
    }
    let resolved;
    try {
      const base = new URL(payload.origin);
      resolved = new URL(trimmed, new URL(baseDirectory, base).href);
    } catch {
      return null;
    }
    if (resolved.origin !== payload.origin) return null;
    return `${resolved.pathname}${resolved.search}`;
  };

  let output = xml.replace(/(<(?:BaseURL|Location|PatchLocation)\b[^>]*>)([^<]*)(<\/(?:BaseURL|Location|PatchLocation)>)/gi,
    (_match, open, value, close) => {
      const trimmed = value.trim();
      if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
        const resolved = resolveResource(trimmed, manifestDirectory);
        if (!resolved) return `${open}${close}`;
        const canonical = canonicalResource(resolved);
        return canonical && authorizeResource(payload, canonical) ? `${open}${prefix}${canonical}${close}` : `${open}${close}`;
      }
      return `${open}${value}${close}`;
    });
  output = output.replace(/<Representation\b[^>]*>[\s\S]*?<\/Representation>|<Representation\b[^>]*\/>/gi, (representation) => {
    let blockDirectory = directory;
    const blockBase = representation.match(/<BaseURL\b[^>]*>([^<]+)<\/BaseURL>/i);
    if (blockBase) {
      try {
        const resolved = new URL(blockBase[1].trim(), new URL(directory, payload.origin).href);
        if (resolved.origin === payload.origin) blockDirectory = resolved.pathname.endsWith('/') ? resolved.pathname : `${resolved.pathname}/`;
      } catch {}
    }
    return representation.replace(/((?:media|initialization|sourceURL|xlink:href|href|source)=")([^"]+)(")/gi,
      (_match, open, value, close) => {
        const resolved = resolveResource(value, blockDirectory);
        if (!resolved) return `${open}${close}`;
        const canonical = canonicalResource(resolved);
        return canonical && authorizeResource(payload, canonical) ? `${open}${prefix}${canonical}${close}` : `${open}${close}`;
      });
  });
  return output;
}

function corsHeaders(env, browserOrigin) {
  const allowedBrowserOrigin = typeof env.CORS_ALLOWED_ORIGIN === 'string' ? env.CORS_ALLOWED_ORIGIN : '';
  if (!allowedBrowserOrigin) return { allowed: false, origin: null, headers: {} };
  try {
    const allowed = new URL(allowedBrowserOrigin);
    if (allowed.username || allowed.password || (allowed.protocol !== 'https:' && env.ALLOW_HTTP_TEST_ORIGINS !== '1')) {
      return { allowed: false, origin: null, headers: {} };
    }
  } catch {
    return { allowed: false, origin: null, headers: {} };
  }
  const corsAllowed = typeof browserOrigin === 'string' && browserOrigin === allowedBrowserOrigin;
  return corsAllowed
    ? { allowed: true, origin: allowedBrowserOrigin, headers: { 'access-control-allow-origin': allowedBrowserOrigin,
        'access-control-expose-headers': 'Content-Range,Accept-Ranges,Content-Length,Content-Type,ETag,Last-Modified' } }
    : { allowed: false, origin: allowedBrowserOrigin, headers: {} };
}

function safeResponse(body, status, env, browserOrigin, extra = {}) {
  const headers = new Headers(extra);
  headers.set('cache-control', extra['cache-control'] || 'no-store');
  const cors = corsHeaders(env, browserOrigin);
  for (const [name, value] of Object.entries(cors.headers)) headers.set(name, value);
  return new Response(body, { status, headers });
}

async function readManifest(stream, advertisedLength, limit) {
  if (advertisedLength !== null && advertisedLength > limit) {
    throw Object.assign(new Error('DASH manifest too large'), { status: 413 });
  }
  if (!stream) throw Object.assign(new Error('Empty DASH manifest'), { status: 422 });
  const reader = stream.getReader();
  let bytes = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        throw Object.assign(new Error('DASH manifest too large'), { status: 413 });
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(error.message || 'manifest cancelled'); } catch {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (bytes === 0) throw Object.assign(new Error('Empty DASH manifest'), { status: 422 });
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  let xml;
  try { xml = new TextDecoder('utf-8', { fatal: true }).decode(result); } catch {
    throw Object.assign(new Error('DASH manifest is not valid UTF-8'), { status: 422 });
  }
  return xml;
}

export async function handleMediaRequest(request, env, now = Date.now()) {
  const url = new URL(request.url);
  const browserOrigin = request.headers.get('origin');
  const cors = corsHeaders(env, browserOrigin);
  const allowedBrowserOrigin = cors.origin;
  const corsAllowed = cors.allowed;
  if (request.method === 'OPTIONS') {
    if (!allowedBrowserOrigin) return safeResponse('CORS origin not configured', 503, env, browserOrigin);
    if (!corsAllowed) return safeResponse('CORS origin not allowed', 403, env, browserOrigin);
    return safeResponse(null, 204, env, browserOrigin, {
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'Range, If-Range, If-None-Match, If-Modified-Since',
      'access-control-max-age': '86400'
    });
  }
  const match = url.pathname.match(/^\/media\/(v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\/.*)?$/);
  if (!match) return safeResponse('Not found', 404, env, browserOrigin);
  const token = match[1];
  const payload = await verifyCapability(token, env.MEDIA_CAPABILITY_SECRET, now);
  if (!payload) return safeResponse('Playback capability expired or invalid', 410, env, browserOrigin);
  if (!['GET', 'HEAD'].includes(request.method)) {
    return safeResponse('Method not allowed', 405, env, browserOrigin, { allow: 'GET, HEAD' });
  }
  if (!match[2]) {
    if (payload.resourceMode === 'single') match[2] = payload.manifestPath;
    else return safeResponse('Resource is not authorized', 403, env, browserOrigin);
  }
  const resource = canonicalResource(match[2]);
  if (!resource || !authorizeResource(payload, resource)) {
    return safeResponse('Resource is not authorized', 403, env, browserOrigin);
  }
  const allowedOrigins = parseUpstreamAllowlist(env.UPSTREAM_ALLOWED_ORIGINS, env);
  if (!allowedOrigins) return safeResponse('Upstream origin allowlist is missing or invalid', 503, env, browserOrigin);
  if (!allowedOrigins.has(payload.origin)) return safeResponse('Upstream origin is not authorized', 403, env, browserOrigin);
  let upstreamUrl;
  try {
    upstreamUrl = new URL(resource, payload.origin);
  } catch {
    return safeResponse('Media resource is invalid', 502, env, browserOrigin);
  }
  if (upstreamUrl.origin !== payload.origin || upstreamUrl.username || upstreamUrl.password) {
    return safeResponse('Upstream resource is not authorized', 403, env, browserOrigin);
  }

  const headers = new Headers();
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  if (env.UPSTREAM_AUTHORIZATION) headers.set('authorization', env.UPSTREAM_AUTHORIZATION);
  if (activeRequests >= (Number(env.MEDIA_MAX_CONCURRENT_REQUESTS) || MAX_CONCURRENT_REQUESTS)) {
    return safeResponse('Media relay is busy', 429, env, browserOrigin, { 'retry-after': '5' });
  }
  activeRequests += 1;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  request.signal?.addEventListener('abort', cancel, { once: true });
  let abortListenerAttached = true;
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: controller.signal
    });
  } catch {
    activeRequests = Math.max(0, activeRequests - 1);
    request.signal?.removeEventListener('abort', cancel);
    abortListenerAttached = false;
    if (controller.signal.aborted) return safeResponse(null, 499, env, browserOrigin);
    return safeResponse('Upstream media request failed', 502, env, browserOrigin);
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    activeRequests -= 1;
    request.signal?.removeEventListener('abort', cancel);
    abortListenerAttached = false;
    return safeResponse('Upstream redirects are not permitted', 502, env, browserOrigin);
  }

  const outputHeaders = new Headers();
  if (corsAllowed) outputHeaders.set('access-control-allow-origin', allowedBrowserOrigin);
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control', 'expires']) {
    if (upstream.headers.has(name)) outputHeaders.set(name, upstream.headers.get(name));
  }
  outputHeaders.set('x-content-type-options', 'nosniff');
  if (!outputHeaders.has('cache-control')) outputHeaders.set('cache-control', 'private, no-store');
  if (request.method === 'HEAD') {
    activeRequests -= 1;
    request.signal?.removeEventListener('abort', cancel);
    return safeResponse(null, upstream.status, env, browserOrigin, outputHeaders);
  }
  if (upstream.status === 304) {
    activeRequests -= 1;
    request.signal?.removeEventListener('abort', cancel);
    return safeResponse(null, 304, env, browserOrigin, outputHeaders);
  }
  if (resource.toLowerCase().endsWith('.mpd') && upstream.status >= 200 && upstream.status < 300 &&
      /(?:dash\+xml|application\/xml|text\/xml)/i.test(upstream.headers.get('content-type') || '')) {
    const advertised = upstream.headers.has('content-length') ? Number(upstream.headers.get('content-length')) : null;
    if (advertised !== null && (!Number.isSafeInteger(advertised) || advertised < 0 || advertised > MAX_MANIFEST_BYTES)) {
      activeRequests -= 1;
      return safeResponse(advertised > MAX_MANIFEST_BYTES ? 'DASH manifest too large' : 'Invalid manifest content length',
        advertised > MAX_MANIFEST_BYTES ? 413 : 422, env, browserOrigin);
    }
    let xml;
    try {
      xml = await readManifest(upstream.body, advertised, MAX_MANIFEST_BYTES);
    } catch (error) {
      return safeResponse(error.message || 'Invalid DASH manifest', error.status || 422, env, browserOrigin);
    } finally {
      activeRequests = Math.max(0, activeRequests - 1);
      request.signal?.removeEventListener('abort', cancel);
    }
    try {
      const rewritten = rewriteManifest(xml, url.origin, token, payload);
      outputHeaders.delete('content-length');
      return safeResponse(rewritten, upstream.status, env, browserOrigin, outputHeaders);
    } catch (error) {
      return safeResponse(error.message || 'Invalid DASH manifest', 422, env, browserOrigin);
    }
  }
  if (!upstream.body) {
    activeRequests = Math.max(0, activeRequests - 1);
    request.signal?.removeEventListener('abort', cancel);
    return safeResponse(null, upstream.status, env, browserOrigin, outputHeaders);
  }
  const reader = upstream.body.getReader();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeRequests = Math.max(0, activeRequests - 1);
    request.signal?.removeEventListener('abort', cancel);
  };
  const stream = new ReadableStream({
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch {
        release();
        controller.abort();
        streamController.error(new Error('Upstream media stream failed'));
      }
    },
    async cancel(reason) {
      release();
      controller.abort();
      try { await reader.cancel(reason); } catch {}
    }
  });
  return safeResponse(stream, upstream.status, env, browserOrigin, outputHeaders);
}

export default {
  async fetch(request, env) {
    return handleMediaRequest(request, env);
  }
};
