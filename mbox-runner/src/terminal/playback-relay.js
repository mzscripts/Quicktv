'use strict';

const crypto = require('node:crypto');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const { isPublicHttpUrl, cleanHeaderValue } = require('./vlc-process-monitor');

const DEFAULT_TTL_MS = 3 * 60_000;
const MAX_LEASE_MS = 8 * 60 * 60_000;
const MIN_RENEW_INTERVAL_MS = 15_000;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
// Direct captures are only relayed when they are one self-contained media file.
const DIRECT_FORMATS = new Set(['mp4', 'webm']);
const MAX_CAPABILITIES = 8;
const MAX_CONCURRENT_PER_CAPABILITY = 24;
const MAX_CONCURRENT_TOTAL = 64;
const REWRITABLE_ATTRIBUTES = new Set(['media', 'initialization', 'sourceurl', 'href', 'xlink:href']);
const URL_TEXT_ELEMENTS = new Set(['baseurl', 'location', 'patchlocation']);
// What VLC itself identifies as when it was not launched with --http-user-agent.
const DEFAULT_VLC_USER_AGENT = 'VLC/3.0.21 LibVLC/3.0.21';
// Only validators and ranges come from the browser; identity headers come from VLC's captured context.
const DIRECT_PASSTHROUGH_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'];
const SIDECAR_PASSTHROUGH_HEADERS = [...DIRECT_PASSTHROUGH_HEADERS, 'accept', 'user-agent', 'referer'];
// Response headers that help identify why a CDN refused a request. None of them carry credentials.
const DIAGNOSTIC_RESPONSE_HEADERS = ['content-type', 'content-length', 'server', 'via', 'x-cache', 'cf-ray', 'x-amz-cf-id', 'x-request-id', 'retry-after', 'www-authenticate', 'x-error', 'x-reason'];
const DIAGNOSTIC_BODY_BYTES = 512;

function defaultRequest(options) {
  return options.protocol === 'https:' ? https.request(options) : http.request(options);
}

function digest(capability) {
  return crypto.createHash('sha256').update(capability).digest('hex');
}

function formatForPath(pathname) {
  const lower = String(pathname || '').toLowerCase();
  if (lower.endsWith('.mpd')) return 'dash';
  if (lower.endsWith('.m3u8')) return 'hls';
  if (lower.endsWith('.mp4')) return 'mp4';
  if (lower.endsWith('.webm')) return 'webm';
  return 'stream';
}

// Direct targets are resolved again at connect time so DNS rebinding cannot reach a private address.
// Node may ask for every address (autoSelectFamily) or for a single one.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const list = Array.isArray(addresses) ? addresses : [];
    if (!list.length) return callback(new Error('Playback target did not resolve'));
    if (list.some((entry) => !isPublicHttpUrl(`http://${entry.address.includes(':') ? `[${entry.address}]` : entry.address}/`))) {
      return callback(new Error('Playback target resolved to a private address'));
    }
    if (options?.all) return callback(null, list);
    const [first] = list;
    callback(null, first.address, first.family);
  });
}

function configuredOrigin(env = process.env) {
  const configured = env.PLAYBACK_PUBLIC_ORIGIN;
  if (!configured && env.NODE_ENV === 'production') return null;
  const value = configured || `http://localhost:${env.PORT || 3000}`;
  let origin;
  try { origin = new URL(value); } catch { throw new Error('PLAYBACK_PUBLIC_ORIGIN must be a valid HTTP(S) origin'); }
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('PLAYBACK_PUBLIC_ORIGIN must contain only an HTTP(S) origin');
  }
  // HTTPS is required for reachable production origins; a loopback origin never leaves the machine,
  // and local Docker runs are served over http.
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (env.NODE_ENV === 'production' && origin.protocol !== 'https:' && !loopback) {
    throw new Error('PLAYBACK_PUBLIC_ORIGIN must use HTTPS in production');
  }
  return origin.origin;
}

function parseSidecarUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase()) || !url.port) return null;
  const match = url.pathname.match(/^\/(https|http)\/([^/]+)(\/.*)?$/);
  if (!match || url.username || url.password || url.hash) return null;
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/i.test(match[2])) return null;
  let target;
  try { target = new URL(`${match[1]}://${match[2]}/`); } catch { return null; }
  const portMatch = match[2].match(/:([0-9]+)$/);
  if (target.username || target.password || !target.hostname || (portMatch && (Number(portMatch[1]) < 1 || Number(portMatch[1]) > 65535))) return null;
  return { port: Number(url.port), route: url.pathname, search: url.search, targetAuthority: match[2].toLowerCase(), targetScheme: match[1] };
}

function safePathname(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\') || pathname.includes('\0')) return false;
  try {
    for (const part of pathname.split('/')) {
      const decoded = decodeURIComponent(part);
      if (decoded === '.' || decoded === '..' || decoded.includes('\\') || decoded.includes('\0')) return false;
    }
  } catch { return false; }
  return true;
}

function routeKind(pathname, record) {
  const pathMatch = pathname.match(/^\/(https|http)\/([^/]+)(\/.*)?$/);
  if (pathMatch && pathMatch[2].toLowerCase() === record.targetAuthority && [...record.allowedPrefixes].some((prefix) => pathname.startsWith(prefix))) return 'target';
  if (record.allowedSubPaths.has(pathname)) return 'subtitle';
  return null;
}

function targetPathPrefix(pathname) {
  const match = pathname.match(/^\/(https|http)\/([^/]+)(\/.*)?$/);
  if (!match) return null;
  const resourcePath = match[3] || '/';
  const directory = resourcePath.slice(0, resourcePath.lastIndexOf('/') + 1) || '/';
  return `/${match[1]}/${match[2]}${directory}`;
}

function externalizeSidecarUrl(value, record, learnTargetPrefix = false) {
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname.toLowerCase());
  if (loopback && (parsed.protocol !== 'http:' || Number(parsed.port) !== record.port || parsed.username || parsed.password || parsed.hash)) {
    throw new Error('DASH manifest references an unregistered local proxy');
  }
  if (!loopback) return null;
  if (!safePathname(parsed.pathname)) return null;
  let kind = routeKind(parsed.pathname, record);
  if (!kind && learnTargetPrefix) {
    const targetMatch = parsed.pathname.match(/^\/(https|http)\/([^/]+)(\/.*)?$/);
    if (targetMatch && targetMatch[2].toLowerCase() === record.targetAuthority) {
      const prefix = targetPathPrefix(parsed.pathname);
      if (prefix) {
        record.allowedPrefixes.add(prefix);
        kind = 'target';
      }
    }
  }
  if (!kind) {
    const subtitle = parsed.pathname.match(/^\/sub\/(.+)$/);
    if (subtitle) {
      let source;
      try { source = new URL(decodeURIComponent(subtitle[1])); } catch { return null; }
      if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) return null;
      record.allowedSubPaths.add(parsed.pathname);
      return `${record.publicPrefix}${parsed.pathname}${parsed.search}`;
    }
    throw new Error('DASH manifest references an unregistered StreamRelay path');
  }
  if (kind === 'target') {
    const prefix = targetPathPrefix(parsed.pathname);
    if (prefix) record.allowedPrefixes.add(prefix);
  }
  return `${record.publicPrefix}${parsed.pathname}${parsed.search}`;
}

function learnRelativeRoute(value, record, manifestPath) {
  if (!value || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return;
  try {
    const resolved = new URL(value, `http://127.0.0.1:${record.port}${manifestPath}`);
    if (resolved.hostname !== '127.0.0.1' || Number(resolved.port) !== record.port || !safePathname(resolved.pathname)) return;
    const prefix = targetPathPrefix(resolved.pathname);
    if (prefix && resolved.pathname.includes(`/${record.targetAuthority}/`)) record.allowedPrefixes.add(prefix);
  } catch {}
}

function rewriteDashManifest(xml, record, manifestPath = record.route) {
  if (/<!DOCTYPE/i.test(xml)) throw new Error('DASH manifest document types are not supported');
  let parseError = null;
  const document = new DOMParser({
    onError: (level, message) => { if (level !== 'warning') parseError ||= message; }
  }).parseFromString(xml, 'application/xml');
  if (parseError || !document.documentElement || document.getElementsByTagName('parsererror').length) throw new Error('Invalid DASH manifest XML');

  const visit = (node) => {
    if (node.nodeType === 1) {
      for (let index = 0; index < node.attributes.length; index += 1) {
        const attribute = node.attributes.item(index);
        if (!REWRITABLE_ATTRIBUTES.has(attribute.name.toLowerCase())) continue;
        const replacement = externalizeSidecarUrl(attribute.value, record, true);
        if (replacement) attribute.value = replacement;
        else learnRelativeRoute(attribute.value, record, manifestPath);
      }
      if (URL_TEXT_ELEMENTS.has(node.localName?.toLowerCase())) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType !== 3 && child.nodeType !== 4) continue;
          const raw = child.nodeValue || '';
          const leading = raw.match(/^\s*/)?.[0] || '';
          const trailing = raw.match(/\s*$/)?.[0] || '';
          const replacement = externalizeSidecarUrl(raw.trim(), record, true);
          if (replacement) child.nodeValue = `${leading}${replacement}${trailing}`;
          else learnRelativeRoute(raw.trim(), record, manifestPath);
        }
      }
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  };
  visit(document);
  return new XMLSerializer().serializeToString(document);
}

class PlaybackRelay {
  constructor({ origin = configuredOrigin(), ttlMs = DEFAULT_TTL_MS, now = Date.now, httpRequest = defaultRequest, onRevoke = () => {}, onActivity = () => {}, isSessionActive = () => true, debug = process.env.PLAYBACK_DEBUG === '1', logger = console } = {}) {
    this.origin = origin;
    this.ttlMs = ttlMs;
    this.now = now;
    this.httpRequest = httpRequest;
    this.onRevoke = onRevoke;
    this.onActivity = onActivity;
    this.isSessionActive = isSessionActive;
    this.debug = debug;
    this.logger = logger;
    this.records = new Map();
    this.bySession = new WeakMap();
    this.activeRequests = 0;
  }

  register(session, sidecarUrl, metadata = {}) {
    if (!this.origin || !session || session.finished || this.records.size >= MAX_CAPABILITIES) return null;
    const sidecar = parseSidecarUrl(sidecarUrl);
    if (!sidecar) return null;
    const capability = crypto.randomBytes(32).toString('base64url');
    const key = digest(capability);
    const eventId = crypto.randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    const publicPrefix = `${this.origin}/playback/${capability}`;
    const record = {
      key, session, port: sidecar.port, route: sidecar.route, initialSearch: sidecar.search, targetAuthority: sidecar.targetAuthority,
      targetScheme: sidecar.targetScheme, allowedSubPaths: new Set(), publicPrefix, eventId,
      allowedPrefixes: new Set([targetPathPrefix(sidecar.route)]),
      expiresAt, leaseStartedAt: this.now(), lastRenewalAt: this.now() - MIN_RENEW_INTERVAL_MS, active: 0, revoked: false, timer: null
    };
    const timerDelay = Math.max(1, expiresAt - this.now());
    record.timer = setTimeout(() => this.revoke(key, 'expired'), timerDelay);
    record.timer.unref?.();
    this.records.set(key, record);
    let keys = this.bySession.get(session);
    if (!keys) { keys = new Set(); this.bySession.set(session, keys); }
    keys.add(key);
    return {
      event_id: eventId,
      url: `${publicPrefix}${sidecar.route}`,
      format: formatForPath(sidecar.route),
      captured_at: metadata.captured_at || new Date(this.now()).toISOString(),
      expires_at: new Date(expiresAt).toISOString()
    };
  }

  // A capture that VLC received as a public URL has no sidecar route. Give the browser a
  // same-origin capability for exactly that one file, so the signed upstream URL never
  // reaches the page and no open proxy is created.
  //
  // metadata.httpReferrer / metadata.httpUserAgent are VLC's own request headers. They are kept
  // on this capability record only, so the upstream fetch matches what VLC sent and a later
  // playback can never inherit them.
  registerDirect(session, url, metadata = {}) {
    if (!this.origin || !session || session.finished || this.records.size >= MAX_CAPABILITIES) return null;
    if (typeof url !== 'string' || url.length > 8192 || !isPublicHttpUrl(url)) return null;
    let target;
    try { target = new URL(url); } catch { return null; }
    if (target.username || target.password || target.hash) return null;
    const format = formatForPath(target.pathname);
    if (!DIRECT_FORMATS.has(format)) return null;

    const capability = crypto.randomBytes(32).toString('base64url');
    const key = digest(capability);
    const eventId = crypto.randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    const publicPrefix = `${this.origin}/playback/${capability}`;
    const upstreamReferer = cleanHeaderValue(metadata.httpReferrer);
    const record = {
      key, session, direct: target, directPath: target.pathname, port: null,
      upstreamReferer: upstreamReferer && /^https?:\/\//i.test(upstreamReferer) ? upstreamReferer : null,
      upstreamUserAgent: cleanHeaderValue(metadata.httpUserAgent, 512),
      route: target.pathname, initialSearch: target.search, targetAuthority: target.host.toLowerCase(),
      targetScheme: target.protocol.slice(0, -1), allowedSubPaths: new Set(), publicPrefix, eventId,
      allowedPrefixes: new Set(), expiresAt, leaseStartedAt: this.now(), lastRenewalAt: this.now() - MIN_RENEW_INTERVAL_MS, active: 0, revoked: false, timer: null
    };
    const timerDelay = Math.max(1, expiresAt - this.now());
    record.timer = setTimeout(() => this.revoke(key, 'expired'), timerDelay);
    record.timer.unref?.();
    this.records.set(key, record);
    let keys = this.bySession.get(session);
    if (!keys) { keys = new Set(); this.bySession.set(session, keys); }
    keys.add(key);
    return {
      event_id: eventId,
      url: `${publicPrefix}${target.pathname}`,
      format,
      captured_at: metadata.captured_at || new Date(this.now()).toISOString(),
      expires_at: new Date(expiresAt).toISOString()
    };
  }

  lookup(capability) {
    if (typeof capability !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(capability)) return null;
    const key = digest(capability);
    const record = this.records.get(key);
    if (!record || record.revoked || record.expiresAt <= this.now() || record.session.finished) {
      if (record) this.revoke(key, 'expired');
      return null;
    }
    return record;
  }

  renew(session, eventId) {
    const keys = this.bySession.get(session);
    if (!keys || session.finished || !this.isSessionActive(session)) return null;
    const record = [...keys].map((key) => this.records.get(key)).find((item) => item?.eventId === eventId);
    if (!record || record.revoked || record.expiresAt <= this.now()) return null;
    if (this.now() - record.lastRenewalAt < MIN_RENEW_INTERVAL_MS) return null;
    if (this.now() - record.leaseStartedAt >= MAX_LEASE_MS) {
      this.revoke(record.key, 'lease_limit');
      return null;
    }
    record.expiresAt = this.now() + this.ttlMs;
    record.lastRenewalAt = this.now();
    clearTimeout(record.timer);
    record.timer = setTimeout(() => this.revoke(record.key, 'expired'), this.ttlMs);
    record.timer.unref?.();
    return { expires_at: new Date(record.expiresAt).toISOString(), max_lease_ms: MAX_LEASE_MS };
  }

  revokeEvent(session, eventId, reason = 'playback_ended') {
    const keys = this.bySession.get(session);
    const record = keys && [...keys].map((key) => this.records.get(key)).find((item) => item?.eventId === eventId);
    return record ? this.revoke(record.key, reason) : false;
  }

  revoke(key, reason = 'unavailable') {
    const record = this.records.get(key);
    if (!record || record.revoked) return false;
    record.revoked = true;
    clearTimeout(record.timer);
    this.records.delete(key);
    this.bySession.get(record.session)?.delete(key);
    try { this.onRevoke(record.session, { type: 'playback_revoked', event_id: record.eventId, reason }); } catch {}
    return true;
  }

  revokeSession(session) {
    for (const key of [...(this.bySession.get(session) || [])]) this.revoke(key, 'session_ended');
    this.bySession.delete(session);
  }

  // Opt-in (PLAYBACK_DEBUG=1). Records why a CDN refused a direct fetch: status, non-secret response
  // headers, the start of the body, and which identity headers we sent. Query strings (signed URLs),
  // cookies and the Referer value itself are never logged.
  logUpstreamFailure(record, upstreamResponse, sentHeaders) {
    if (!this.debug || !this.logger?.warn) return;
    const responseHeaders = {};
    for (const name of DIAGNOSTIC_RESPONSE_HEADERS) {
      const value = upstreamResponse.headers[name];
      if (value !== undefined) responseHeaders[name] = String(value).slice(0, 200);
    }
    let referrerHost = null;
    try { referrerHost = sentHeaders.referer ? new URL(sentHeaders.referer).host : null; } catch {}
    let body = '';
    upstreamResponse.on('data', (chunk) => {
      if (body.length < DIAGNOSTIC_BODY_BYTES) body += chunk.toString('utf8').slice(0, DIAGNOSTIC_BODY_BYTES - body.length);
    });
    upstreamResponse.once('end', () => {
      this.logger.warn('[playback-relay] upstream refused direct fetch', JSON.stringify({
        status: upstreamResponse.statusCode,
        target: `${record.direct.host}${record.direct.pathname}`,
        sent: { userAgent: sentHeaders['user-agent'], refererHost, range: sentHeaders.range || null },
        responseHeaders,
        bodyStart: body.replace(/\s+/g, ' ').trim()
      }));
    });
  }

  async handle(request, response) {
    const rawTarget = request.url || '';
    if (rawTarget.length > 8192) return this.sendError(response, 414, 'Playback request target is too large');
    const [rawPath, rawSearch = ''] = rawTarget.split('?', 2);
    const match = rawPath.match(/^\/playback\/([A-Za-z0-9_-]{43})(\/.*)$/);
    if (!match) return this.sendError(response, 404, 'Not found');
    const record = this.lookup(match[1]);
    if (!record) return this.sendError(response, 410, 'Playback link expired or revoked');
    if (record.session.finished || !this.isSessionActive(record.session)) {
      this.revoke(record.key, 'session_ended');
      return this.sendError(response, 410, 'Playback link expired or revoked');
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return this.sendError(response, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    if (Number(request.headers['content-length'] || 0) > 0 || request.headers['transfer-encoding']) return this.sendError(response, 400, 'Request bodies are not allowed');
    if (record.direct) {
      // A direct capability can fetch only the one file it was registered for.
      if (match[2] !== record.directPath) return this.sendError(response, 404, 'Not found');
    } else if (!safePathname(match[2]) || !routeKind(match[2], record)) {
      return this.sendError(response, 404, 'Not found');
    }
    if (record.active >= MAX_CONCURRENT_PER_CAPABILITY) return this.sendError(response, 429, 'Too many playback requests');
    if (this.activeRequests >= MAX_CONCURRENT_TOTAL) return this.sendError(response, 429, 'Playback relay is busy');
    record.active += 1;
    this.activeRequests += 1;
    try { this.onActivity(record.session); } catch {}
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      record.active = Math.max(0, record.active - 1);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    };

    const options = record.direct ? {
      protocol: record.direct.protocol, hostname: record.direct.hostname,
      port: record.direct.port || undefined, method: request.method,
      path: `${record.direct.pathname}${record.direct.search}`,
      headers: { connection: 'close' }, timeout: 20_000, lookup: publicLookup
    } : {
      host: '127.0.0.1', port: record.port, method: request.method,
      path: `${match[2]}${rawSearch ? `?${rawSearch}` : match[2] === record.route ? record.initialSearch : ''}`,
      headers: { connection: 'close' }, timeout: 20_000
    };
    for (const name of record.direct ? DIRECT_PASSTHROUGH_HEADERS : SIDECAR_PASSTHROUGH_HEADERS) {
      const value = request.headers[name];
      if (typeof value === 'string' && value.length <= 4096 && !/[\r\n]/.test(value)) options.headers[name] = value;
    }
    if (record.direct) {
      // The CDN issued this URL to VLC, so it must see VLC's identity, never the page's own
      // Referer (Quicktv's origin) or the browser's User-Agent.
      options.headers.accept = '*/*';
      options.headers['user-agent'] = record.upstreamUserAgent || DEFAULT_VLC_USER_AGENT;
      if (record.upstreamReferer) options.headers.referer = record.upstreamReferer;
    }

    let upstream;
    try { upstream = this.httpRequest(options); }
    catch { release(); this.revoke(record.key, 'unavailable'); return this.sendError(response, 502, 'Playback relay unavailable'); }
    const fail = () => {
      release();
      if (!response.headersSent) this.sendError(response, 502, 'Playback relay unavailable');
      else response.destroy();
      this.revoke(record.key, 'unavailable');
    };
    upstream.setTimeout?.(20_000, () => upstream.destroy(new Error('Sidecar timeout')));
    upstream.on('error', fail);
    response.on('close', () => { if (!response.writableEnded) upstream.destroy(); release(); });
    upstream.on('response', (sidecarResponse) => {
      if (record.direct && sidecarResponse.statusCode >= 300 && sidecarResponse.statusCode < 400) {
        sidecarResponse.resume?.();
        release();
        this.sendError(response, 502, 'The selected direct stream redirected upstream; Quicktv cannot safely preserve that redirect through this capability.');
        return;
      }
      const isManifest = request.method !== 'HEAD' && (match[2].toLowerCase().endsWith('.mpd') || /(?:dash\+xml|application\/xml|text\/xml)/i.test(sidecarResponse.headers['content-type'] || ''));
      if (isManifest && sidecarResponse.statusCode >= 200 && sidecarResponse.statusCode < 300) {
        const chunks = [];
        let bytes = 0;
        sidecarResponse.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_MANIFEST_BYTES) sidecarResponse.destroy(new Error('DASH manifest too large'));
          else chunks.push(chunk);
        });
        sidecarResponse.on('end', () => {
          try {
            const rewritten = Buffer.from(rewriteDashManifest(Buffer.concat(chunks).toString('utf8'), record, match[2]));
            response.writeHead(sidecarResponse.statusCode, {
              'content-type': 'application/dash+xml', 'content-length': rewritten.length,
              'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
              'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'"
            });
            response.end(rewritten);
            release();
          } catch { fail(); }
        });
        sidecarResponse.on('error', fail);
        return;
      }

      if (record.direct && sidecarResponse.statusCode >= 400) this.logUpstreamFailure(record, sidecarResponse, options.headers);
      const headers = {};
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'expires']) {
        const value = sidecarResponse.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      headers['cache-control'] = 'private, no-store';
      const location = sidecarResponse.headers.location;
      if (!record.direct && typeof location === 'string') {
        const replacement = externalizeSidecarUrl(new URL(location, `http://127.0.0.1:${record.port}`).href, record);
        if (replacement) headers.location = replacement;
      }
      headers['x-content-type-options'] = 'nosniff';
      headers['x-frame-options'] = 'DENY';
      headers['content-security-policy'] = "default-src 'none'; frame-ancestors 'none'";
      response.writeHead(sidecarResponse.statusCode || 502, headers);
      sidecarResponse.on('error', fail);
      sidecarResponse.on('end', release);
      sidecarResponse.pipe(response);
    });
    upstream.end();
  }

  sendError(response, status, message, headers = {}) {
    if (response.headersSent || response.destroyed) { response.destroy(); return; }
    const body = `${message}\n`;
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
    response.end(body);
  }
}

module.exports = {
  PlaybackRelay, configuredOrigin, parseSidecarUrl, rewriteDashManifest,
  safePathname, formatForPath, MAX_MANIFEST_BYTES, MAX_CAPABILITIES, DEFAULT_TTL_MS, MAX_LEASE_MS, MIN_RENEW_INTERVAL_MS, DEFAULT_VLC_USER_AGENT
};
