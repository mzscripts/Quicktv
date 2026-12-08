'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const pty = require('node-pty');
const { WebSocket, WebSocketServer } = require('ws');
const { VlcProcessMonitor } = require('../terminal/vlc-process-monitor');
const { PlaybackRelay } = require('../terminal/playback-relay');
const { collectProcessSnapshot, scanDownloadDirectory } = require('./resource-diagnostics');
const { DownloadManager } = require('./downloads');

const TICKET_TTL_MS = 30_000;
const MAX_TICKETS = 32;
const MAX_CONNECTIONS = 4;
const MAX_TICKETS_PER_IP_PER_MINUTE = 10;
const AUTH_TIMEOUT_MS = 5_000;
const SESSION_TIMEOUT_MS = 10 * 60_000;
const PLAYBACK_LEASE_MAX_MS = 8 * 60 * 60_000;
const IDLE_TIMEOUT_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;
const DIAGNOSTICS_INTERVAL_MS = 15_000;
const MEMORY_WARNING_INTERVAL_MS = 60_000;
const MEMORY_WARNING_THRESHOLD_PERCENT = 80;
const DOWNLOAD_STORAGE_CHECK_MS = 5_000;
const DEFAULT_SESSION_DOWNLOAD_LIMIT_BYTES = 7 * 1024 * 1024 * 1024;
const DOWNLOAD_STORAGE_RESERVE_BYTES = 256 * 1024 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 64 * 1024;
const MAX_OUTPUT_FRAME_BYTES = 16 * 1024;
const MAX_OUTPUT_QUEUE_BYTES = 1024 * 1024;
const MAX_INPUT_MESSAGE_BYTES = 2048;
const MAX_COLS = 200;
const MAX_ROWS = 80;

function activePlaybackTimeoutDelay(session, now = Date.now()) {
  const playbackLimit = session.playbackStartedAt && session.playbackStartedAt + PLAYBACK_LEASE_MAX_MS;
  if (!playbackLimit || session.playbackLeaseUntil <= now || now >= playbackLimit) return null;
  return Math.max(1, Math.min(session.playbackLeaseUntil, playbackLimit) - now);
}

function activeDownloadTimeoutDelay(session, now = Date.now()) {
  const downloadLimit = session.downloadStartedAt && session.downloadStartedAt + PLAYBACK_LEASE_MAX_MS;
  if (!downloadLimit || session.downloadLeaseUntil <= now || now >= downloadLimit) return null;
  return Math.max(1, Math.min(session.downloadLeaseUntil, downloadLimit) - now);
}

function downloadStorageLimit(freeBytes) {
  if (!Number.isFinite(freeBytes) || freeBytes < 0) return 0;
  return Math.max(0, Math.min(
    DEFAULT_SESSION_DOWNLOAD_LIMIT_BYTES,
    freeBytes - DOWNLOAD_STORAGE_RESERVE_BYTES
  ));
}

function ticketDigest(ticket) {
  return crypto.createHash('sha256').update(ticket).digest('hex');
}

function jsonMessage(value) {
  return JSON.stringify(value);
}

class TerminalService {
  constructor() {
    this.tickets = new Map();
    this.ticketRates = new Map();
    this.openSockets = 0;
    this.activeSession = null;
    this.sessionStarting = false;
    this.shuttingDown = false;
    this.diagnosticsInProgress = false;
    this.lastMemoryWarningAt = 0;
    const diagnosticsInterval = Number.parseInt(process.env.RUNNER_DIAGNOSTICS_INTERVAL_MS || '', 10);
    this.diagnosticsIntervalMs = Number.isInteger(diagnosticsInterval) && diagnosticsInterval >= 5_000
      ? Math.min(diagnosticsInterval, 60 * 60_000)
      : DIAGNOSTICS_INTERVAL_MS;
    const memoryWarningThreshold = Number.parseInt(process.env.RUNNER_MEMORY_WARNING_THRESHOLD_PERCENT || '', 10);
    this.memoryWarningThresholdPercent = Number.isInteger(memoryWarningThreshold) && memoryWarningThreshold >= 50 && memoryWarningThreshold <= 99
      ? memoryWarningThreshold
      : MEMORY_WARNING_THRESHOLD_PERCENT;
    this.vlcMonitor = new VlcProcessMonitor();
    this.playbackRelay = new PlaybackRelay({
      onActivity: (session) => {
        if (this.activeSession !== session || session.finished) return;
        const now = Date.now();
        session.lastActivityAt = now;
        session.playbackStartedAt ||= now;
        session.playbackLeaseUntil = now + this.playbackRelay.ttlMs;
      },
      onRevoke: (session, event) => this.sendControl(session.ws, event)
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
    this.heartbeat = setInterval(() => this.pingClients(), HEARTBEAT_MS);
    this.heartbeat.unref();
    this.diagnosticsTimer = process.env.RUNNER_DIAGNOSTICS === '1'
      ? setInterval(() => {
        this.logDiagnostics().catch((error) => {
          process.stderr.write(`[runner-diagnostics] snapshot_failed ${JSON.stringify({ code: error.code || error.name || 'unknown' })}\n`);
        });
      }, this.diagnosticsIntervalMs)
      : null;
    this.diagnosticsTimer?.unref();
  }

  issueTicket(clientKey) {
    if (this.shuttingDown) return { status: 503, body: { error: 'Service is shutting down' } };
    const now = Date.now();
    for (const [digest, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(digest);
    for (const [key, rate] of this.ticketRates) if (rate.windowStart + 60_000 <= now) this.ticketRates.delete(key);
    if (this.tickets.size >= MAX_TICKETS) return { status: 429, body: { error: 'Too many outstanding terminal tickets' } };
    if (!this.ticketRates.has(clientKey) && this.ticketRates.size >= 1024) {
      const oldestKey = this.ticketRates.keys().next().value;
      if (oldestKey !== undefined) this.ticketRates.delete(oldestKey);
    }

    const rate = this.ticketRates.get(clientKey);
    if (rate && rate.windowStart + 60_000 > now && rate.count >= MAX_TICKETS_PER_IP_PER_MINUTE) {
      return { status: 429, body: { error: 'Too many terminal ticket requests' } };
    }
    if (!rate || rate.windowStart + 60_000 <= now) this.ticketRates.set(clientKey, { windowStart: now, count: 1 });
    else rate.count += 1;

    const ticket = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now + TICKET_TTL_MS;
    this.tickets.set(ticketDigest(ticket), { expiresAt });
    return { status: 201, body: { ticket, expiresAt: new Date(expiresAt).toISOString(), websocketPath: '/ws/terminal' } };
  }

  redeemTicket(ticket) {
    if (typeof ticket !== 'string' || ticket.length < 32 || ticket.length > 128) return false;
    const digest = ticketDigest(ticket);
    const record = this.tickets.get(digest);
    if (!record) return false;
    this.tickets.delete(digest);
    return record.expiresAt > Date.now();
  }

  handleUpgrade(request, socket, head) {
    let pathname;
    try { pathname = new URL(request.url, 'http://localhost').pathname; }
    catch { socket.destroy(); return; }
    if (pathname !== '/ws/terminal' || request.url.includes('?')) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (this.shuttingDown || this.openSockets >= MAX_CONNECTIONS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.openSockets += 1;
    socket.once('close', () => { this.openSockets = Math.max(0, this.openSockets - 1); });
    this.wss.handleUpgrade(request, socket, head, (ws) => {
      ws.isAlive = true;
      ws.on('error', () => {});
      this.wss.emit('connection', ws, request);
      this.authenticateSocket(ws);
    });
  }

  authenticateSocket(ws) {
    let settled = false;
    const authTimer = setTimeout(() => {
      if (!settled) ws.close(4401, 'Ticket required');
    }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    const onMessage = (data, isBinary) => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      ws.off('message', onMessage);
      if (isBinary) {
        ws.close(1008, 'Text authentication message required');
        return;
      }
      let message;
      try { message = JSON.parse(data.toString('utf8')); }
      catch { ws.close(1008, 'Invalid authentication message'); return; }
      if (!message || message.type !== 'auth' || !this.redeemTicket(message.ticket)) {
        ws.close(4401, 'Invalid or expired ticket');
        return;
      }
      if (this.activeSession) {
        ws.close(4409, 'A terminal session is already active');
        return;
      }
      this.startSession(ws).catch(() => ws.close(1011, 'Could not start terminal session'));
    };
    ws.on('message', onMessage);
    ws.once('close', () => clearTimeout(authTimer));
  }

  async startSession(ws) {
    if (this.shuttingDown || this.activeSession || this.sessionStarting || ws.readyState !== WebSocket.OPEN) {
      ws.close(1013, 'Terminal service is unavailable');
      return;
    }
    this.sessionStarting = true;
    let home;
    let downloadDir;
    let downloadStorageLimitBytes;
    try {
      home = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-terminal-'));
      downloadDir = path.join(home, 'Downloads', 'MovieBox-TUI');
      await fs.mkdir(downloadDir, { recursive: true, mode: 0o700 });
      const disk = await fs.statfs(downloadDir);
      downloadStorageLimitBytes = downloadStorageLimit(Number(disk.bavail) * Number(disk.bsize));
    }
    catch (error) {
      this.sessionStarting = false;
      if (home) await fs.rm(home, { recursive: true, force: true });
      throw error;
    }
    if (this.shuttingDown || this.activeSession || ws.readyState !== WebSocket.OPEN) {
      this.sessionStarting = false;
      await fs.rm(home, { recursive: true, force: true });
      ws.close(1013, 'Terminal service is unavailable');
      return;
    }

    const env = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: home,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: 'C.UTF-8',
    };
    const downloadToken = crypto.randomBytes(32).toString('base64url');
    const session = {
      ws, home, downloadDir, downloadStorageLimitBytes,
      downloads: null, downloadStartedAt: 0, downloadLeaseUntil: 0,
      pty: null, startedAt: Date.now(), lastActivityAt: Date.now(),
      inputBytes: 0, finished: false, timers: [], outputQueue: [], queuedOutputBytes: 0, sendingOutput: false
    };
    session.downloads = new DownloadManager(downloadDir, downloadToken, {
      storageLimitBytes: downloadStorageLimitBytes,
      onActivity: () => {
        if (session.finished) return;
        const now = Date.now();
        session.lastActivityAt = now;
        session.downloadStartedAt ||= now;
        session.downloadLeaseUntil = now + IDLE_TIMEOUT_MS;
      }
    });
    this.activeSession = session;
    this.sessionStarting = false;
    try {
      // Fixed Node executable and fixed console entrypoint: no shell or client-selected command is spawned.
      session.pty = pty.spawn(process.execPath, [path.join(__dirname, '../terminal/console.js')], {
        name: 'xterm-256color', cols: 80, rows: 24, cwd: home, env, encoding: 'utf8'
      });
    } catch (error) {
      this.activeSession = null;
      await fs.rm(home, { recursive: true, force: true });
      throw error;
    }

    const timer = (fn, delay) => {
      const id = setTimeout(fn, delay);
      id.unref();
      session.timers.push(id);
    };
    const absoluteCheck = () => {
      if (session.finished) return;
      const now = Date.now();
      const extensions = [
        activePlaybackTimeoutDelay(session, now),
        activeDownloadTimeoutDelay(session, now)
      ].filter((extension) => extension !== null);
      if (extensions.length) timer(absoluteCheck, Math.max(...extensions));
      else this.finishSession(session, 'session_timeout');
    };
    timer(absoluteCheck, SESSION_TIMEOUT_MS);
    const idleCheck = () => {
      if (session.finished) return;
      if (Date.now() - session.lastActivityAt >= IDLE_TIMEOUT_MS) {
        this.finishSession(session, 'idle_timeout');
        return;
      }
      timer(idleCheck, IDLE_TIMEOUT_MS);
    };
    timer(idleCheck, IDLE_TIMEOUT_MS);
    let storageCheckInProgress = false;
    const checkDownloadStorage = async () => {
      if (session.finished || storageCheckInProgress) return;
      storageCheckInProgress = true;
      try {
        const stats = await scanDownloadDirectory(session.downloadDir);
        if (stats.activePartialFiles > 0) session.downloads.onActivity();
        if (stats.allocatedBytes > session.downloadStorageLimitBytes) {
          this.finishSession(session, 'download_storage_limit');
          return;
        }
      } catch (error) {
        process.stderr.write(`[runner-downloads] storage_check_failed ${JSON.stringify({ code: error.code || error.name || 'unknown' })}\n`);
      } finally {
        storageCheckInProgress = false;
      }
      if (!session.finished) timer(checkDownloadStorage, DOWNLOAD_STORAGE_CHECK_MS);
    };
    timer(checkDownloadStorage, DOWNLOAD_STORAGE_CHECK_MS);

    session.pty.onData((data) => {
      if (session.finished || ws.readyState !== WebSocket.OPEN) return;
      this.queueTerminalOutput(session, data);
    });
    session.pty.onExit(({ exitCode, signal }) => {
      this.finishSession(session, 'process_exit', { exitCode, signal });
    });
    this.vlcMonitor.start({
      session,
      rootPid: session.pty.pid,
      emit: (event) => this.sendPlaybackEvent(session, event)
    }).catch(() => {});
    ws.on('message', (data, isBinary) => this.handleSessionMessage(session, data, isBinary));
    ws.once('close', () => this.finishSession(session, 'disconnect'));
    ws.once('error', () => this.finishSession(session, 'socket_error'));
    ws.on('pong', () => { ws.isAlive = true; });
    ws.send(jsonMessage({
      type: 'ready', cols: 80, rows: 24, maxSessionSeconds: SESSION_TIMEOUT_MS / 1000,
      downloadDirectory: session.downloadDir, downloadToken,
      downloadStorageLimitBytes: session.downloadStorageLimitBytes
    }));
  }

  handleSessionMessage(session, data, isBinary) {
    if (session.finished) return;
    session.lastActivityAt = Date.now();
    if (isBinary || data.length > 3072) {
      this.protocolError(session, 'Messages must be small JSON text frames');
      return;
    }
    let message;
    try { message = JSON.parse(data.toString('utf8')); }
    catch { this.protocolError(session, 'Invalid JSON message'); return; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
      this.protocolError(session, 'Invalid message shape');
      return;
    }
    if (message.type === 'input') {
      if (typeof message.data !== 'string' || message.data.length === 0 || Buffer.byteLength(message.data) > MAX_INPUT_MESSAGE_BYTES) {
        this.protocolError(session, 'Invalid input data');
        return;
      }
      session.inputBytes += Buffer.byteLength(message.data);
      if (session.inputBytes > MAX_INPUT_BYTES) { this.finishSession(session, 'input_limit'); return; }
      session.pty.write(message.data);
      return;
    }
    if (message.type === 'resize') {
      const { cols, rows } = message;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || cols > MAX_COLS || rows < 5 || rows > MAX_ROWS) {
        this.protocolError(session, 'Terminal size is out of range');
        return;
      }
      session.pty.resize(cols, rows);
      return;
    }
    if (message.type === 'terminate') {
      this.finishSession(session, 'client_terminated');
      return;
    }
    if (message.type === 'playback_lease') {
      if (typeof message.event_id !== 'string' || message.event_id.length > 64 || typeof message.active !== 'boolean') {
        this.protocolError(session, 'Invalid playback lease');
        return;
      }
      if (message.active) {
        const lease = this.playbackRelay.renew(session, message.event_id);
        if (lease) {
            this.playbackRelay.onActivity(session);
          this.sendControl(session.ws, { type: 'playback_lease', event_id: message.event_id, ...lease });
        }
      } else {
        this.playbackRelay.revokeEvent(session, message.event_id, 'playback_ended');
          if (session.currentPlaybackEventId === message.event_id) session.currentPlaybackEventId = null;
        session.playbackLeaseUntil = 0;
      }
      return;
    }
    this.protocolError(session, 'Unknown message type');
  }

  protocolError(session, message) {
    this.sendControl(session.ws, { type: 'error', error: message });
    session.ws.close(1008, 'Invalid terminal message');
    this.finishSession(session, 'protocol_error');
  }

  sendControl(ws, value) {
    const frame = jsonMessage(value);
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount + Buffer.byteLength(frame) <= MAX_WS_BUFFERED_BYTES) ws.send(frame);
  }

  sendPlaybackEvent(session, event) {
    if (!session || session.finished || this.activeSession !== session || session.ws.readyState !== WebSocket.OPEN) return false;
    if (!event || !['playback_candidate', 'playback_ready', 'playback_unavailable'].includes(event.type)) return false;
    try {
      // VLC's request headers are relay-internal. They go to the one capability they belong to
      // (never onto the session, so a later playback cannot inherit them) and are stripped from
      // anything forwarded to the browser.
      const { httpReferrer, httpUserAgent, ...publicEvent } = event;
      if (['playback_candidate', 'playback_ready', 'playback_unavailable'].includes(event.type)) {
        const previousEventId = session.currentPlaybackEventId;
        if (previousEventId) this.playbackRelay.revokeEvent(session, previousEventId, 'replaced');
        session.currentPlaybackEventId = null;
      }
      if (event.type === 'playback_candidate') {
        const link = this.playbackRelay.register(session, event.sidecar_url, { captured_at: event.captured_at });
        if (!link) this.sendControl(session.ws, { type: 'playback_unavailable', event_id: event.event_id, source: event.source, reason: 'relay_unavailable', captured_at: event.captured_at });
        else {
          session.currentPlaybackEventId = link.event_id;
          this.sendControl(session.ws, { type: 'playback_ready', ...link, source: 'moviebox_streamrelay' });
        }
        return Boolean(link);
      }
      // Only single-file direct captures can be relayed without inventing a manifest proxy.
      if (event.type === 'playback_ready' && typeof event.url === 'string') {
        const link = this.playbackRelay.registerDirect(session, event.url, { captured_at: event.captured_at, httpReferrer, httpUserAgent });
        if (link) {
          session.currentPlaybackEventId = link.event_id;
          this.sendControl(session.ws, { type: 'playback_ready', ...link, source: 'quicktv_relay' });
          return true;
        }
      }
      if (event.type === 'playback_ready' && typeof event.url === 'string') {
        this.sendControl(session.ws, {
          type: 'playback_unavailable', event_id: event.event_id, source: event.source,
          reason: 'unsupported_direct_format', format: event.format || 'unknown', captured_at: event.captured_at
        });
        return false;
      }
      this.sendControl(session.ws, publicEvent);
      return true;
    }
    catch { return false; }
  }

  handlePlaybackRequest(request, response) {
    return this.playbackRelay.handle(request, response);
  }

  async handleDownloadsRequest(request, response, pathname) {
    const session = this.activeSession;
    if (!session?.downloads || session.finished) {
      response.writeHead(410, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: 'Download session has ended' }));
      return;
    }
    try { await session.downloads.handle(request, response, pathname); }
    catch (error) {
      process.stderr.write(`[runner-downloads] request_failed ${JSON.stringify({ code: error.code || error.name || 'unknown', method: request.method })}\n`);
      if (!response.headersSent && !response.destroyed) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        response.end(JSON.stringify({ error: 'Download request failed' }));
      } else if (!response.destroyed) response.destroy();
    }
  }

  finishSession(session, reason, exit = null) {
    if (!session || session.finished) return;
    session.finished = true;
    this.playbackRelay.revokeSession(session);
    if (process.env.RUNNER_DIAGNOSTICS === '1') {
      process.stdout.write(`[runner-diagnostics] terminal_session_end ${JSON.stringify({
        reason, durationMs: Date.now() - session.startedAt, exitCode: exit?.exitCode ?? null, signal: exit?.signal ?? null
      })}\n`);
    }
    for (const timer of session.timers) clearTimeout(timer);
    this.vlcMonitor.stopSession(session);
    session.downloads?.close();

    if (this.activeSession === session) this.activeSession = null;
    if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
      this.sendControl(session.ws, { type: 'terminated', reason, ...(exit || {}) });
      if (session.ws.readyState === WebSocket.OPEN) session.ws.close(1000, reason.slice(0, 120));
    }
    let homeRemoved = false;
    const removeHome = () => {
      if (homeRemoved || typeof session.home !== 'string') return;
      homeRemoved = true;
      fs.rm(session.home, { recursive: true, force: true }).catch((error) => {
        process.stderr.write(`[runner] session_cleanup_failed ${JSON.stringify({ code: error.code || error.name || 'unknown' })}\n`);
      });
    };
    if (session.pty && !exit && typeof session.pty.onExit === 'function') {
      const cleanupTimeout = setTimeout(removeHome, 2500);
      cleanupTimeout.unref();
      session.pty.onExit(() => {
        clearTimeout(cleanupTimeout);
        removeHome();
      });
      try { session.pty.kill('SIGTERM'); }
      catch {
        clearTimeout(cleanupTimeout);
        removeHome();
      }
    } else {
      if (session.pty && !exit) {
        try { session.pty.kill('SIGTERM'); } catch {}
      }
      removeHome();
    }
  }

  queueTerminalOutput(session, output) {
    let chunk = '';
    let bytes = 0;
    for (const character of output) {
      const characterBytes = Buffer.byteLength(character);
      if (bytes + characterBytes > MAX_OUTPUT_FRAME_BYTES && chunk) {
        this.enqueueOutputChunk(session, chunk, bytes);
        chunk = '';
        bytes = 0;
      }
      chunk += character;
      bytes += characterBytes;
    }
    if (chunk) this.enqueueOutputChunk(session, chunk, bytes);
    this.flushTerminalOutput(session);
  }

  enqueueOutputChunk(session, data, bytes) {
    if (session.finished) return;
    if (session.queuedOutputBytes + bytes > MAX_OUTPUT_QUEUE_BYTES) {
      this.finishSession(session, 'output_backpressure');
      return;
    }
    session.outputQueue.push({ data, bytes });
    session.queuedOutputBytes += bytes;
  }

  flushTerminalOutput(session) {
    if (session.finished || session.sendingOutput || session.ws.readyState !== WebSocket.OPEN) return;
    while (session.outputQueue.length && session.ws.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
      const item = session.outputQueue.shift();
      session.queuedOutputBytes -= item.bytes;
      session.sendingOutput = true;
      session.ws.send(jsonMessage({ type: 'output', data: item.data }), (error) => {
        session.sendingOutput = false;
        if (error) {
          this.finishSession(session, 'socket_error');
          return;
        }
        this.flushTerminalOutput(session);
      });
      if (session.ws.bufferedAmount >= MAX_WS_BUFFERED_BYTES) return;
    }
  }

  async logDiagnostics() {
    if (this.diagnosticsInProgress) return;
    this.diagnosticsInProgress = true;
    try {
      const memory = process.memoryUsage();
      const session = this.activeSession;
      const [processes, downloads] = await Promise.all([
        collectProcessSnapshot(),
        session ? scanDownloadDirectory(session.downloadDir) : Promise.resolve(null)
      ]);
      const sockets = [...this.wss.clients];
      const socketBufferedBytes = sockets.reduce((total, ws) => total + ws.bufferedAmount, 0);
      const snapshot = {
        node: {
          pid: process.pid,
          rssBytes: memory.rss,
          heapUsedBytes: memory.heapUsed,
          heapTotalBytes: memory.heapTotal,
          externalBytes: memory.external,
          arrayBuffersBytes: memory.arrayBuffers
        },
        cgroupMemory: processes.cgroupMemory,
        processCount: processes.processCount,
        omittedProcessCount: processes.omittedProcessCount,
        processRoleCounts: processes.roleCounts,
        processes: processes.processes,
        webSocketClients: sockets.length,
        webSocketBufferedBytes: socketBufferedBytes,
        terminalPtys: session?.pty ? 1 : 0,
        terminalPtyPid: session?.pty?.pid || null,
        terminalOutputQueuedBytes: session?.queuedOutputBytes || 0,
        playbackSessions: this.playbackRelay.records.size,
        upstreamRequests: this.playbackRelay.activeRequests,
        downloads
      };
      process.stdout.write(`[runner-diagnostics] resources ${JSON.stringify(snapshot)}\n`);

      const usage = processes.cgroupMemory.usagePercent;
      const now = Date.now();
      if (usage !== null && usage >= this.memoryWarningThresholdPercent &&
          now - this.lastMemoryWarningAt >= MEMORY_WARNING_INTERVAL_MS) {
        this.lastMemoryWarningAt = now;
        process.stderr.write(`[runner-warning] memory_pressure ${JSON.stringify({
          usagePercent: usage,
          currentBytes: processes.cgroupMemory.currentBytes,
          limitBytes: processes.cgroupMemory.limitBytes,
          processes: processes.processes.slice(0, 8)
        })}\n`);
      }
    } finally {
      this.diagnosticsInProgress = false;
    }
  }

  pingClients() {
    for (const ws of this.wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        if (this.activeSession && this.activeSession.ws === ws) this.finishSession(this.activeSession, 'heartbeat_timeout');
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }

  shutdown() {
    this.shuttingDown = true;
    this.vlcMonitor.shutdown();
    clearInterval(this.heartbeat);
    if (this.diagnosticsTimer) clearInterval(this.diagnosticsTimer);
    this.tickets.clear();
    if (this.activeSession) this.finishSession(this.activeSession, 'server_shutdown');
    for (const ws of this.wss.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        this.sendControl(ws, { type: 'server_shutdown' });
        ws.close(1012, 'Service restart');
      } else if (ws.readyState !== WebSocket.CLOSING) ws.terminate();
    }
    const forceClose = setTimeout(() => {
      for (const ws of this.wss.clients) ws.terminate();
    }, 2000);
    forceClose.unref();
    this.wss.close();
  }
}

module.exports = {
  TerminalService, SESSION_TIMEOUT_MS, IDLE_TIMEOUT_MS, PLAYBACK_LEASE_MAX_MS,
  activePlaybackTimeoutDelay, activeDownloadTimeoutDelay, downloadStorageLimit
};
