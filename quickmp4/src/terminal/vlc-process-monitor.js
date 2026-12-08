'use strict';

const fs = require('node:fs/promises');
const net = require('node:net');
const dns = require('node:dns/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const VLC_EXECUTABLES = new Set(['vlc', 'vlc.real', 'vlc-bin', 'vlc-wrapper']);
const URL_RE = /^https?:\/\//i;

function splitCmdline(buffer) {
  return buffer.toString('utf8').split('\0').filter((arg) => arg.length > 0);
}

function parseProcStat(text) {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const ppid = Number(fields[1]);
  const startTime = fields[19];
  if (!Number.isInteger(ppid) || !/^\d+$/.test(startTime)) return null;
  return { ppid, startTime };
}

function ipv4IsPrivate(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19 || b === 51 && octets[2] === 100)) ||
    (a === 203 && b === 0 && octets[2] === 113) || a >= 224;
}

function isPublicHttpUrl(value) {
  if (typeof value !== 'string' || !URL_RE.test(value)) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || /\.(local|internal|lan|home|home\.arpa|corp)$/.test(hostname) || (!hostname.includes('.') && net.isIP(hostname) === 0)) return false;
  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && ipv4IsPrivate(hostname)) return false;
  if (ipVersion === 6) {
    const mappedV4 = hostname.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
    if (mappedV4 ? ipv4IsPrivate(mappedV4) : hostname === '::1' || hostname === '::' || hostname.startsWith('fc') || hostname.startsWith('fd') || /^fe[89a-f]/.test(hostname) || hostname.startsWith('ff') || hostname.startsWith('2001:db8:') || hostname.startsWith('64:ff9b:')) return false;
  }
  return true;
}

async function resolvesToPublicAddress(value, lookup = dns.lookup) {
  if (!isPublicHttpUrl(value)) return false;
  let hostname;
  try { hostname = new URL(value).hostname.replace(/^\[|\]$/g, ''); } catch { return false; }
  if (net.isIP(hostname)) return true;
  try {
    const answers = await lookup(hostname, { all: true, verbatim: true });
    return Array.isArray(answers) && answers.length > 0 && answers.every((answer) => {
      const address = answer.address;
      return net.isIP(address) === 4 ? !ipv4IsPrivate(address) : net.isIP(address) === 6 && !isPublicHttpUrl(`http://[${address}]/`);
    });
  } catch { return false; }
}

function extractStreamUrl(argv) {
  const takesValue = new Set(['--http-referrer', '--http-user-agent', '--sub-file', '--sub-file-encoding', '--input-slave']);
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (takesValue.has(arg)) { i += 1; continue; }
    if (arg.startsWith('--http-referrer=') || arg.startsWith('--http-user-agent=') || arg.startsWith('--sub-file=') || arg.startsWith('--input-slave=')) continue;
    if (!URL_RE.test(arg)) continue;
    if (isPublicHttpUrl(arg)) return arg;
  }
  return null;
}

// A header value is only usable if it can be sent verbatim on one HTTP header line.
function cleanHeaderValue(value, maxLength = 2048) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

// Reads VLC's own request context from its argv. Supports "--opt value" and "--opt=value".
// Each flag consumes exactly its value, so adjacent flags are never skipped.
function extractVlcHttpHeaders(argv) {
  let httpReferrer = null;
  let httpUserAgent = null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--http-referrer') { httpReferrer = cleanHeaderValue(argv[i + 1]); i += 1; continue; }
    if (arg === '--http-user-agent') { httpUserAgent = cleanHeaderValue(argv[i + 1]); i += 1; continue; }
    if (arg.startsWith('--http-referrer=')) { httpReferrer = cleanHeaderValue(arg.slice('--http-referrer='.length)); continue; }
    if (arg.startsWith('--http-user-agent=')) { httpUserAgent = cleanHeaderValue(arg.slice('--http-user-agent='.length)); continue; }
  }
  if (httpReferrer && !URL_RE.test(httpReferrer)) httpReferrer = null;
  return { httpReferrer, httpUserAgent };
}

function hasLocalSidecarUrl(argv) {
  return argv.some((arg) => {
    if (!URL_RE.test(arg)) return false;
    try {
      const { hostname } = new URL(arg);
      const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return host === 'localhost' || host.endsWith('.localhost') || /\.(local|internal|lan|home|home\.arpa|corp)$/.test(host) || !host.includes('.') || net.isIP(host) > 0 && !isPublicHttpUrl(arg);
    } catch { return false; }
  });
}

function extractLocalSidecarUrl(argv) {
  for (const arg of argv) {
    if (!URL_RE.test(arg)) continue;
    let parsed;
    try { parsed = new URL(arg); } catch { continue; }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'http:' || host !== '127.0.0.1' || !parsed.port) continue;
    if (/^\/(?:https|http)\/[^/]+\//.test(parsed.pathname)) return parsed.href;
  }
  return null;
}

function streamFormat(value) {
  let pathname = '';
  try { pathname = new URL(value).pathname.toLowerCase(); } catch {}
  if (pathname.endsWith('.m3u8')) return 'hls';
  if (pathname.endsWith('.mpd')) return 'dash';
  if (/\.mp4$/.test(pathname)) return 'mp4';
  return 'unknown';
}

function isVlcExecutable(exe) {
  const base = path.basename(exe || '').toLowerCase();
  return VLC_EXECUTABLES.has(base) && (exe.startsWith('/usr/') || exe.startsWith('/bin/') || exe.startsWith('/proc/'));
}

function isMovieboxExecutable(exe) {
  return path.basename(exe || '').toLowerCase() === 'moviebox-tui' && exe.startsWith('/usr/local/bin/');
}

function isMovieboxProcess(info) {
  // Native MovieBox detection: exe path /usr/local/bin/moviebox-tui
  const exeIsMoviebox = path.basename(info.exe || '').toLowerCase() === 'moviebox-tui' && info.exe.startsWith('/usr/local/bin/');
  // Rosetta MovieBox detection: argv entry exactly equals /usr/local/bin/moviebox-tui
  const argvIsMoviebox = info.argv && info.argv.some((arg) => arg === '/usr/local/bin/moviebox-tui');
  return exeIsMoviebox || argvIsMoviebox;
}

function isMissingProc(error) {
  return error && ['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'EIO'].includes(error.code);
}

class VlcProcessMonitor {
  constructor({ procRoot = '/proc', intervalMs = 750, readFile = fs.readFile, readlink = fs.readlink, readdir = fs.readdir, lookup = dns.lookup, now = Date.now, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
    this.procRoot = procRoot;
    this.intervalMs = intervalMs;
    this.readFile = readFile;
    this.readlink = readlink;
    this.readdir = readdir;
    this.lookup = lookup;
    this.now = now;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.sessions = new Set();
    this.closed = false;
  }

  async processInfo(pid) {
    const procPath = path.join(this.procRoot, String(pid));
    try {
      const [statText, cmdline, exe] = await Promise.all([
        this.readFile(path.join(procPath, 'stat'), 'utf8'),
        this.readFile(path.join(procPath, 'cmdline')),
        this.readlink(path.join(procPath, 'exe'))
      ]);
      const stat = parseProcStat(statText);
      if (!stat) return null;
      return { pid, ...stat, argv: splitCmdline(cmdline), exe };
    } catch (error) {
      if (isMissingProc(error)) return null;
      throw error;
    }
  }

  async start({ session, rootPid, emit }) {
    if (this.closed) throw new Error('Process monitor is shut down');
    const root = await this.processInfo(rootPid);
    if (!root) throw new Error('Could not establish terminal process identity');
    if (this.closed || session.finished) return null;
    const record = { session, rootPid, rootStartTime: root.startTime, emit, seen: new Set(), stopped: false, timer: null, running: false };
    const scan = () => this.scan(record).catch(() => {});
    record.timer = this.setIntervalImpl(scan, this.intervalMs);
    record.timer.unref?.();
    this.sessions.add(record);
    await scan(record);
    return record;
  }

  belongsTo(info, table, record) {
    let current = info;
    const visited = new Set();
    let hasMovieboxAncestor = false;
    while (current && !visited.has(current.pid)) {
      if (isMovieboxProcess(current)) hasMovieboxAncestor = true;
      if (current.pid === record.rootPid) return current.startTime === record.rootStartTime && hasMovieboxAncestor;
      visited.add(current.pid);
      current = table.get(current.ppid);
    }
    return false;
  }

  async scan(record) {
    if (record.stopped || this.closed || record.running) return;
    record.running = true;
    try {
      const names = await this.readdir(this.procRoot);
      const pids = names.filter((name) => /^\d+$/.test(name)).map(Number);
      const infos = await Promise.all(pids.map((pid) => this.processInfo(pid).catch(() => null)));
      const table = new Map(infos.filter(Boolean).map((info) => [info.pid, info]));
      const root = table.get(record.rootPid);
      if (!root || root.startTime !== record.rootStartTime) { this.stopRecord(record); return; }
      for (const info of table.values()) {
        if (!isVlcExecutable(info.exe) || !this.belongsTo(info, table, record)) continue;
        const identity = `${info.pid}:${info.startTime}`;
        if (record.seen.has(identity)) continue;
        record.seen.add(identity);
        let streamUrl = extractStreamUrl(info.argv);
        if (streamUrl && !(await resolvesToPublicAddress(streamUrl, this.lookup))) streamUrl = null;
        if (record.stopped || record.session.finished) continue;
        let event;
        if (streamUrl) {
          event = {
            type: 'playback_ready', event_id: crypto.randomUUID(), source: 'vlc_process',
            url: streamUrl, format: streamFormat(streamUrl), captured_at: new Date(this.now()).toISOString()
          };
          // VLC's own upstream request context. Relay-internal: the terminal service strips it
          // before any event reaches the browser.
          const { httpReferrer, httpUserAgent } = extractVlcHttpHeaders(info.argv);
          if (httpReferrer) event.httpReferrer = httpReferrer;
          if (httpUserAgent) event.httpUserAgent = httpUserAgent;
        } else {
          const sidecarUrl = extractLocalSidecarUrl(info.argv);
          if (sidecarUrl) event = {
            type: 'playback_candidate', event_id: crypto.randomUUID(), source: 'vlc_process',
            sidecar_url: sidecarUrl, format: streamFormat(sidecarUrl), captured_at: new Date(this.now()).toISOString()
          };
          else if (hasLocalSidecarUrl(info.argv)) event = {
            type: 'playback_unavailable', event_id: crypto.randomUUID(), source: 'vlc_process',
            reason: 'sidecar_url', captured_at: new Date(this.now()).toISOString()
          };
        }
        if (!event) continue;
        try { record.emit(event); } catch {}
      }
    } finally {
      record.running = false;
    }
  }

  stopRecord(record) {
    if (!record || record.stopped) return;
    record.stopped = true;
    if (record.timer) this.clearIntervalImpl(record.timer);
    record.seen.clear();
    this.sessions.delete(record);
  }

  stopSession(session) {
    for (const record of this.sessions) if (record.session === session) this.stopRecord(record);
  }

  shutdown() {
    this.closed = true;
    for (const record of [...this.sessions]) this.stopRecord(record);
  }
}

module.exports = {
  VlcProcessMonitor, splitCmdline, parseProcStat, isPublicHttpUrl,
  extractStreamUrl, extractVlcHttpHeaders, cleanHeaderValue, streamFormat, isVlcExecutable, isMovieboxExecutable, isMovieboxProcess, hasLocalSidecarUrl,
  extractLocalSidecarUrl, resolvesToPublicAddress
};
