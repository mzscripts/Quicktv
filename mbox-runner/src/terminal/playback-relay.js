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
const MIN_TTL_MS = 30_000;
const MAX_TTL_MS = 10 * 60_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_HEADER_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const MIN_CONNECTION_TIMEOUT_MS = 1_000;
const MAX_CONNECTION_TIMEOUT_MS = 60_000;
const MIN_HEADER_TIMEOUT_MS = 1_000;
const MAX_HEADER_TIMEOUT_MS = 120_000;
const MIN_IDLE_TIMEOUT_MS = 5_000;
const MAX_IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_REVOCATIONS = 128;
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
const DIAGNOSTIC_RESPONSE_HEADERS = ['content-type', 'content-length', 'server', 'via', 'x-cache', 'cf-ray', 'x-amz-cf-id', 'x-request-id', 'retry-after', 'x-error', 'x-reason'];
const DIAGNOSTIC_BODY_BYTES = 512;

function defaultRequest(options) {
  return options.protocol === 'https:' ? https.request(options) : http.request(options);
}

function digest(capability) {
  return crypto.createHash('sha256').update(capability).digest('hex');
}

function validContentRange(value, statusCode) {
  if (typeof value !== 'string') return false;
  if (statusCode === 206) {
    const match = value.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
    if (!match) return false;
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === '*' ? null : Number(match[3]);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start &&
      (total === null || Number.isSafeInteger(total) && total > end);
  }
  return statusCode === 416 && /^bytes \*\/(?:\d+|\*)$/i.test(value);
}

function diagnosticSource(record) {
  const pathname = record.direct?.pathname || record.route || '';
  return {
    host: record.direct?.hostname || record.targetAuthority || 'streamrelay',
    extension: pathname.match(/\.[a-z0-9]{1,8}$/i)?.[0]?.toLowerCase() || 'unknown'
  };
}

function sanitizeDiagnosticBody(value) {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/([?&](?:sig|signature|token|key|auth|expires)=)[^&\s"'<>]*/gi, '$1[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DIAGNOSTIC_BODY_BYTES);
}

function configuredTtl(value = process.env.PLAYBACK_CAPABILITY_TTL_MS) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed >= MIN_TTL_MS && parsed <= MAX_TTL_MS ? parsed : DEFAULT_TTL_MS;
}

function configuredTimeout(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function base64UrlBytes(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

async function workerAesKey(secret) {
  const derived = await crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const material = new Uint8Array(await crypto.subtle.sign('HMAC', derived, textEncoder.encode('quicktv-worker-aes-key')));
  return crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt']);
}

async function workerHmacKey(secret) {
  return crypto.subtle.importKey('raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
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
  constructor({ origin = configuredOrigin(), ttlMs = configuredTtl(), now = Date.now, httpRequest = defaultRequest, onRevoke = () => {}, onActivity = () => {}, debug = process.env.PLAYBACK_DEBUG === '1', logger = console } = {}) {
    this.origin = origin;
    this.ttlMs = ttlMs;
    this.now = now;
    this.httpRequest = httpRequest;
    this.onRevoke = onRevoke;
    this.onActivity = onActivity;
    this.debug = debug;
    this.logger = logger;
    this.connectionTimeoutMs = configuredTimeout(process.env.PLAYBACK_UPSTREAM_CONNECTION_TIMEOUT_MS, DEFAULT_CONNECTION_TIMEOUT_MS, MIN_CONNECTION_TIMEOUT_MS, MAX_CONNECTION_TIMEOUT_MS);
    this.headerTimeoutMs = configuredTimeout(process.env.PLAYBACK_UPSTREAM_HEADER_TIMEOUT_MS, DEFAULT_HEADER_TIMEOUT_MS, MIN_HEADER_TIMEOUT_MS, MAX_HEADER_TIMEOUT_MS);
    this.idleTimeoutMs = configuredTimeout(process.env.PLAYBACK_UPSTREAM_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, MIN_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS);
    this.records = new Map();
    this.bySession = new WeakMap();
    this.revocations = new Map();
    this.activeRequests = 0;
  }

  logDiagnostic(action, record, details = {}) {
    if (!this.debug || !this.logger?.info) return;
    this.logger.info(`[playback-relay] ${action}`, JSON.stringify({
      ...diagnosticSource(record),
      eventId: record.eventId,
      ...details
    }));
  }

  register(session, sidecarUrl, metadata = {}) {
    if (!this.origin || !session || this.records.size >= MAX_CAPABILITIES) return null;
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
      expiresAt, leaseStartedAt: this.now(), lastRenewalAt: this.now() - MIN_RENEW_INTERVAL_MS, active: 0, requests: new Set(), revoked: false, timer: null
    };
    const timerDelay = Math.max(1, expiresAt - this.now());
    record.timer = setTimeout(() => this.revoke(key, 'expired'), timerDelay);
    record.timer.unref?.();
    this.records.set(key, record);
    let keys = this.bySession.get(session);
    if (!keys) { keys = new Set(); this.bySession.set(session, keys); }
    keys.add(key);
    this.logDiagnostic('session_created', record, { source: 'moviebox_streamrelay', ttlMs: this.ttlMs });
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
    if (!this.origin || !session || this.records.size >= MAX_CAPABILITIES) return null;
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
      allowedPrefixes: new Set(), expiresAt, leaseStartedAt: this.now(), lastRenewalAt: this.now() - MIN_RENEW_INTERVAL_MS, active: 0, requests: new Set(), revoked: false, timer: null
    };
    const timerDelay = Math.max(1, expiresAt - this.now());
    record.timer = setTimeout(() => this.revoke(key, 'expired'), timerDelay);
    record.timer.unref?.();
    this.records.set(key, record);
    let keys = this.bySession.get(session);
    if (!keys) { keys = new Set(); this.bySession.set(session, keys); }
    keys.add(key);
    this.logDiagnostic('session_created', record, { source: 'direct_http', ttlMs: this.ttlMs });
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
    if (!record || record.revoked || record.expiresAt <= this.now()) {
      if (record) this.revoke(key, 'expired');
      return null;
    }
    return record;
  }

  renew(session, eventId) {
    const keys = this.bySession.get(session);
    if (!keys) return null;
    const record = [...keys].map((key) => this.records.get(key)).find((item) => item?.eventId === eventId);
    return record ? this.renewRecord(record) : null;
  }

  renewCapability(capability) {
    const record = this.lookup(capability);
    if (!record) return null;
    return this.renewRecord(record);
  }

  async issueWorkerCapability(capability) {
    const secret = process.env.MEDIA_CAPABILITY_SECRET;
    const workerUrl = process.env.MEDIA_WORKER_URL;
    if (!secret || !workerUrl) return null;
    const record = this.lookup(capability);
    if (!record?.direct || record.direct.search) return null;
    let workerOrigin;
    try {
      workerOrigin = new URL(workerUrl);
      if (!['http:', 'https:'].includes(workerOrigin.protocol) || workerOrigin.username || workerOrigin.password) return null;
    } catch {
      return null;
    }
    const expiresAt = this.now() + Math.min(this.ttlMs, 10 * 60_000);
    const payload = {
      sid: record.eventId,
      origin: record.direct.origin,
      manifestPath: record.direct.pathname,
      basePath: record.direct.pathname.slice(0, record.direct.pathname.lastIndexOf('/') + 1) || '/',
      resourceMode: 'single',
      scope: 'exact',
      resources: [record.direct.pathname],
      exp: Math.floor(expiresAt / 1000),
      ops: ['read']
    };
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const plain = textEncoder.encode(JSON.stringify(payload));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      await workerAesKey(secret),
      plain
    ));
    const nonceText = base64UrlBytes(nonce);
    const ciphertextText = base64UrlBytes(ciphertext);
    const signed = textEncoder.encode(`${nonceText}.${ciphertextText}`);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await workerHmacKey(secret), signed));
    const token = `v1.${nonceText}.${ciphertextText}.${base64UrlBytes(signature)}`;
    return {
      url: `${workerOrigin.origin}/media/${token}${record.direct.pathname}`,
      expires_at: new Date(expiresAt).toISOString()
    };
  }

  renewRecord(record) {
    const now = this.now();
    const leaseDeadline = record.leaseStartedAt + MAX_LEASE_MS;
    if (now >= leaseDeadline) {
      this.revoke(record.key, 'lease_limit');
      return null;
    }
    if (now - record.lastRenewalAt >= MIN_RENEW_INTERVAL_MS) {
      record.expiresAt = Math.min(now + this.ttlMs, leaseDeadline);
      record.lastRenewalAt = now;
      clearTimeout(record.timer);
      record.timer = setTimeout(() => this.revoke(record.key, 'expired'), Math.max(1, record.expiresAt - now));
      record.timer.unref?.();
      this.logDiagnostic('session_renewed', record, { expiresAt: new Date(record.expiresAt).toISOString() });
    }
    try { this.onActivity(record.session); } catch {}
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
    this.logDiagnostic('session_revoked', record, { reason });
    this.records.delete(key);
    this.bySession.get(record.session)?.delete(key);
    if (this.revocations.size >= MAX_REVOCATIONS) this.revocations.delete(this.revocations.keys().next().value);
    this.revocations.set(key, { reason, at: this.now() });
    for (const request of record.requests) request.destroy();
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
    let refererHost = null;
    try { refererHost = sentHeaders.referer ? new URL(sentHeaders.referer).host : null; } catch {}
    let body = '';
    upstreamResponse.on('data', (chunk) => {
      if (body.length < DIAGNOSTIC_BODY_BYTES) body += chunk.toString('utf8').slice(0, DIAGNOSTIC_BODY_BYTES - body.length);
    });
    upstreamResponse.once('end', () => {
      this.logger.warn('[playback-relay] upstream refused direct fetch', JSON.stringify({
        status: upstreamResponse.statusCode,
        ...diagnosticSource(record),
        sent: { usesVlcUserAgent: Boolean(sentHeaders['user-agent']), refererHost, range: sentHeaders.range || null },
        responseHeaders,
        bodyStart: sanitizeDiagnosticBody(body)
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
    if (!record) {
      const revocation = this.revocations.get(digest(match[1]));
      const message = revocation?.reason === 'expired' ? 'Playback capability expired'
        : revocation ? 'Playback session revoked'
          : 'Playback capability not found or expired';
      return this.sendError(response, 410, message);
    }
    if (match[2] === '/renew') {
      if (request.method !== 'POST') return this.sendError(response, 405, 'Method not allowed', { allow: 'POST' });
      if (rawSearch || Number(request.headers['content-length'] || 0) > 0 || request.headers['transfer-encoding']) {
        return this.sendError(response, 400, 'Playback renewal does not accept a request body or query string');
      }
      const lease = this.renewRecord(record);
      if (!lease) return this.sendError(response, 410, 'Playback session reached its maximum lifetime');
      const body = JSON.stringify(lease);
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      response.end(body);
      return;
    }
    if (match[2] === '/stop') {
      if (request.method !== 'POST') return this.sendError(response, 405, 'Method not allowed', { allow: 'POST' });
      if (rawSearch || Number(request.headers['content-length'] || 0) > 0 || request.headers['transfer-encoding']) {
        return this.sendError(response, 400, 'Playback stop does not accept a request body or query string');
      }
      this.revoke(record.key, 'playback_ended');
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    if (match[2] === '/worker') {
      if (request.method !== 'POST') return this.sendError(response, 405, 'Method not allowed', { allow: 'POST' });
      if (rawSearch || Number(request.headers['content-length'] || 0) > 0 || request.headers['transfer-encoding']) {
        return this.sendError(response, 400, 'Worker capability issuance does not accept a request body or query string');
      }
      const worker = await this.issueWorkerCapability(match[1]);
      if (!worker) return this.sendError(response, 409, 'This capture is not safely available through the Worker transport');
      const body = JSON.stringify(worker);
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      response.end(body);
      return;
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
      if (upstream) record.requests.delete(upstream);
    };

    const options = record.direct ? {
      protocol: record.direct.protocol, hostname: record.direct.hostname,
      port: record.direct.port || undefined, method: request.method,
      path: `${record.direct.pathname}${record.direct.search}`,
      headers: { connection: 'close' }, lookup: publicLookup
    } : {
      host: '127.0.0.1', port: record.port, method: request.method,
      path: `${match[2]}${rawSearch ? `?${rawSearch}` : match[2] === record.route ? record.initialSearch : ''}`,
      headers: { connection: 'close' }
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
    catch { release(); return this.sendError(response, 502, 'Playback relay unavailable'); }
    let responseStarted = false;
    let connectionTimer = null;
    let headerTimer = null;
    let idleTimer = null;
    const clearTimers = () => {
      if (connectionTimer) clearTimeout(connectionTimer);
      if (headerTimer) clearTimeout(headerTimer);
      if (idleTimer) clearTimeout(idleTimer);
      connectionTimer = headerTimer = idleTimer = null;
    };
    const fail = (errorCode = 'Playback relay unavailable', statusCode = 502) => {
      if (settled) return;
      clearTimers();
      release();
      if (!response.headersSent) this.sendError(response, statusCode, errorCode);
      else response.destroy();
    };
    const timeoutKind = (kind) => fail(
      kind === 'headers' ? 'The upstream did not return response headers before the timeout'
        : kind === 'idle' ? 'The upstream media stream stopped transmitting'
          : 'The upstream connection could not be established',
      504
    );
    record.requests.add(upstream);
    connectionTimer = setTimeout(() => {
      if (!responseStarted) upstream.destroy(new Error('Upstream connection timeout'));
    }, this.connectionTimeoutMs);
    connectionTimer.unref?.();
    headerTimer = setTimeout(() => {
      if (!responseStarted) timeoutKind('headers');
    }, this.headerTimeoutMs);
    headerTimer.unref?.();
    upstream.once('socket', (socket) => {
      socket.once('connect', () => {
        if (!responseStarted) {
          if (connectionTimer) clearTimeout(connectionTimer);
          connectionTimer = null;
        }
      });
    });
    upstream.on('error', (error) => {
      clearTimers();
      fail(error?.code === 'ECONNRESET' ? 'The upstream connection was reset' : 'Playback relay unavailable');
    });
    response.on('close', () => {
      clearTimers();
      if (!response.writableEnded) upstream.destroy();
      release();
    });
    upstream.on('response', (sidecarResponse) => {
      responseStarted = true;
      if (headerTimer) clearTimeout(headerTimer);
      headerTimer = null;
      if (connectionTimer) clearTimeout(connectionTimer);
      connectionTimer = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          sidecarResponse.destroy(new Error('Upstream idle timeout'));
          timeoutKind('idle');
        }, this.idleTimeoutMs);
        idleTimer.unref?.();
      };
      resetIdleTimer();
      sidecarResponse.on('data', resetIdleTimer);
      sidecarResponse.once('end', () => {
        clearTimers();
      });
      if (record.direct && sidecarResponse.statusCode >= 300 && sidecarResponse.statusCode < 400) {
        let redirectHost = null;
        try { redirectHost = new URL(sidecarResponse.headers.location).host; } catch {}
        this.logDiagnostic('redirect_blocked', record, { status: sidecarResponse.statusCode, redirectHost });
        sidecarResponse.resume?.();
        clearTimers();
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
        sidecarResponse.on('error', () => fail('The upstream media stream failed'));
        return;
      }

      if (record.direct && sidecarResponse.statusCode >= 400) this.logUpstreamFailure(record, sidecarResponse, options.headers);
      const statusCode = sidecarResponse.statusCode || 502;
      const contentRange = sidecarResponse.headers['content-range'];
      const contentLength = sidecarResponse.headers['content-length'];
      const rangeLength = statusCode === 206 ? Number(contentRange?.match(/^bytes (\d+)-(\d+)\//i)?.[2]) -
        Number(contentRange?.match(/^bytes (\d+)-(\d+)\//i)?.[1]) + 1 : null;
      const contentLengthIsValid = typeof contentLength === 'string' && /^\d{1,15}$/.test(contentLength) &&
        Number.isSafeInteger(Number(contentLength)) && (rangeLength === null || Number(contentLength) === rangeLength);
      if ([206, 416].includes(statusCode) && (!validContentRange(contentRange, statusCode) ||
        contentLength !== undefined && !contentLengthIsValid)) {
        sidecarResponse.resume?.();
        clearTimers();
        release();
        this.sendError(response, 502, 'The upstream returned invalid byte-range metadata');
        return;
      }
      this.logDiagnostic('upstream_response', record, {
        status: statusCode,
        range: typeof request.headers.range === 'string' && /^bytes=\d*-\d*$/.test(request.headers.range) ? request.headers.range : null,
        contentRange: [206, 416].includes(statusCode) ? contentRange : null,
        contentType: typeof sidecarResponse.headers['content-type'] === 'string' ? sidecarResponse.headers['content-type'].split(';', 1)[0].slice(0, 100) : null,
        contentLength: contentLengthIsValid ? contentLength : null
      });
      const headers = {};
      for (const name of ['content-type', 'accept-ranges', 'etag', 'last-modified', 'expires']) {
        const value = sidecarResponse.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      if (contentLengthIsValid) headers['content-length'] = contentLength;
      if ([206, 416].includes(statusCode)) headers['content-range'] = contentRange;
      headers['cache-control'] = typeof sidecarResponse.headers['cache-control'] === 'string'
        ? sidecarResponse.headers['cache-control']
        : 'private, no-store';
      if ([401, 403].includes(sidecarResponse.statusCode)) headers['x-quicktv-playback-error'] = 'upstream_authorization';
      else if (record.direct && [404, 410, 419].includes(sidecarResponse.statusCode)) headers['x-quicktv-playback-error'] = 'upstream_expired';
      const location = sidecarResponse.headers.location;
      if (!record.direct && typeof location === 'string') {
        const replacement = externalizeSidecarUrl(new URL(location, `http://127.0.0.1:${record.port}`).href, record);
        if (replacement) headers.location = replacement;
      }
      headers['x-content-type-options'] = 'nosniff';
      headers['x-frame-options'] = 'DENY';
      headers['content-security-policy'] = "default-src 'none'; frame-ancestors 'none'";
      response.writeHead(statusCode, headers);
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
  safePathname, formatForPath, MAX_MANIFEST_BYTES, MAX_CAPABILITIES, DEFAULT_TTL_MS, MAX_LEASE_MS, MIN_RENEW_INTERVAL_MS, DEFAULT_VLC_USER_AGENT,
  MIN_TTL_MS, MAX_TTL_MS, MAX_REVOCATIONS, configuredTtl, validContentRange
};
