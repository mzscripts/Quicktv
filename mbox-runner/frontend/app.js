import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { appendPlayback as renderPlayback, appendUnavailable as renderUnavailable } from './playback.mjs';
import { createPlayer } from './player.mjs';
import dashjs from 'dashjs';
import './styles.css';

const connection = document.querySelector('#connection');
const terminalElement = document.querySelector('#terminal');
const playbackList = document.querySelector('#playbacks');
const playbackCount = document.querySelector('#playback-count');
const empty = document.querySelector('#empty');
const playerSection = document.querySelector('#player-section');
const playerVideo = document.querySelector('#player-video');
const playerStatus = document.querySelector('#player-status');
const playerPlay = document.querySelector('#player-play');
const playerStop = document.querySelector('#player-stop');
const movieboxRetry = document.querySelector('#moviebox-retry');

const player = createPlayer({
  video: playerVideo, status: playerStatus, playButton: playerPlay,
  createDashPlayer: () => dashjs.MediaPlayer().create(),
  errorEvent: dashjs.MediaPlayer.events.ERROR,
  dashEvents: {
    error: dashjs.MediaPlayer.events.ERROR,
    manifestLoaded: dashjs.MediaPlayer.events.MANIFEST_LOADED,
    fragmentCompleted: dashjs.MediaPlayer.events.FRAGMENT_LOADING_COMPLETED,
    trackRendered: dashjs.MediaPlayer.events.TRACK_CHANGE_RENDERED,
    qualityRendered: dashjs.MediaPlayer.events.QUALITY_CHANGE_RENDERED
  },
  onLifecycle: (eventId, active) => playbackLease(eventId, active)
});
let playbackEvent = null;
const playbackLeaseTimers = new Map();
const playbackCapabilities = new Map();

function playbackLease(eventId, active) {
  if (!eventId) return;
  clearTimeout(playbackLeaseTimers.get(eventId));
  playbackLeaseTimers.delete(eventId);
  const capabilityPath = playbackCapabilities.get(eventId);
  if (!capabilityPath) return;
  if (!active) {
    playbackCapabilities.delete(eventId);
    fetch(`${capabilityPath}/stop`, { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    .catch(() => {
      if (playbackEvent === eventId) playerStatus.textContent = 'Playback stopped locally; relay cleanup will expire shortly.';
    });
    return;
  }
  const renew = async () => {
    try {
      const response = await fetch(`${capabilityPath}/renew`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store'
      });
      if (playbackCapabilities.get(eventId) !== capabilityPath) return;
      if (!response.ok) {
        playbackCapabilities.delete(eventId);
        if (playbackEvent !== eventId) return;
        try { sessionStorage.removeItem('quicktv.active-playback'); } catch {}
        const message = response.status === 401 || response.status === 403
          ? 'The upstream source rejected playback authorization.'
          : response.status === 410 ? 'The playback session expired or was revoked.'
            : `Playback renewal failed (HTTP ${response.status}).`;
        playerStatus.dataset.tone = 'error';
        playerStatus.textContent = message;
        return;
      }
      const lease = await response.json();
      updatePlaybackExpiry(eventId, lease.expires_at);
      playbackLeaseTimers.set(eventId, setTimeout(renew, 60_000));
    } catch {
      if (playbackCapabilities.get(eventId) !== capabilityPath || playbackEvent !== eventId) return;
      playerStatus.dataset.tone = 'warn';
      playerStatus.textContent = 'Playback renewal is temporarily unavailable; retrying.';
      playbackLeaseTimers.set(eventId, setTimeout(renew, 15_000));
    }
  };
  renew();
}

const MAX_INPUT_FRAME_BYTES = 1800;
const MAX_INPUT_QUEUE_BYTES = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 48 * 1024;
const encoder = new TextEncoder();

const term = new Terminal({
  cols: 80,
  rows: 24,
  cursorBlink: true,
  scrollback: 3000,
  convertEol: false,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: 13,
  lineHeight: 1.2,
  theme: {
    background: '#0c0d0c', foreground: '#e6e4dc', cursor: '#d6b887',
    selectionBackground: '#75664b88', black: '#111312', red: '#d46a63', green: '#8fae79',
    yellow: '#d1b477', blue: '#819bb7', magenta: '#b79ac4', cyan: '#85b6b2', white: '#e6e4dc',
    brightBlack: '#77786f', brightRed: '#ed887f', brightGreen: '#a8c99b', brightYellow: '#e7cb8e',
    brightBlue: '#9ab5d4', brightMagenta: '#c9add6', brightCyan: '#9cd1cc', brightWhite: '#ffffff'
  },
  allowProposedApi: false
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open(terminalElement);
term.options.disableStdin = true;
term.writeln('Quicktv remote terminal');
term.writeln('Connecting to MovieBox Runner…');

let socket = null;
let sessionReady = false;
let connecting = false;
let generation = 0;
let state = 'disconnected';
let terminalEnded = false;
let hadPreviousSession = false;
let capturedCount = 0;
const playbackCards = new Map();
const playbackExpiryTimers = new Map();
let inputQueue = [];
let queuedInputBytes = 0;
let flushTimer = null;
let resizeTimer = null;
let fitFrame = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

function setState(nextState, message) {
  state = nextState;
  connection.dataset.state = nextState;
  connection.textContent = message;
}

function clearSessionState({ clearTerminal = true } = {}) {
  sessionReady = false;
  inputQueue = [];
  queuedInputBytes = 0;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  term.options.disableStdin = true;
  if (clearTerminal) term.clear();
}

function appendPlayback(message) {
  const card = renderPlayback(message, { document, window, clipboard: navigator.clipboard, playbackList, onCount: updatePlaybackCount });
  if (message.event_id) playbackCards.set(message.event_id, card);
  if (message.event_id && message.expires_at) {
    updatePlaybackExpiry(message.event_id, message.expires_at);
  }
}

function startPlayback(message) {
  playerSection.hidden = false;
  const capability = typeof message.url === 'string' ? message.url.match(/^https?:\/\/[^/]+(\/playback\/[A-Za-z0-9_-]{43})\//) : null;
  if (message.event_id && capability) playbackCapabilities.set(message.event_id, capability[1]);
  const started = player.load(message);
  playbackEvent = started ? message.event_id : null;
  if (started) {
    try { sessionStorage.setItem('quicktv.active-playback', JSON.stringify(message)); } catch {}
  } else if (message.event_id) {
    playbackCapabilities.delete(message.event_id);
    try { sessionStorage.removeItem('quicktv.active-playback'); } catch {}
  }
  console.debug('[quicktv-playback] player-section', {
    visible: !playerSection.hidden, format: message.format || null, source: message.source || null, started
  });
}

function appendUnavailable(message) {
  renderUnavailable(message, { document, playbackList, onCount: updatePlaybackCount });
}

function updatePlaybackCount() {
  capturedCount = playbackList.children.length;
  playbackCount.textContent = String(capturedCount);
  empty.hidden = capturedCount > 0;
}

function removePlaybackCard(eventId) {
  clearTimeout(playbackExpiryTimers.get(eventId));
  playbackExpiryTimers.delete(eventId);
  playbackCards.get(eventId)?.remove();
  playbackCards.delete(eventId);
  updatePlaybackCount();
}

function updatePlaybackExpiry(eventId, expiresAt) {
  const timestamp = new Date(expiresAt).getTime();
  if (!Number.isFinite(timestamp)) return;
  clearTimeout(playbackExpiryTimers.get(eventId));
  playbackExpiryTimers.set(eventId, setTimeout(() => removePlaybackCard(eventId), Math.max(0, timestamp - Date.now())));
}

function handleMovieboxStatus(status) {
  if (status === 'starting') {
    movieboxRetry.hidden = true;
    setState('starting', 'Starting MovieBox...');
  } else if (status === 'started') {
    movieboxRetry.hidden = true;
    setState('connected', 'MovieBox process started.');
  } else if (status === 'failed') {
    movieboxRetry.hidden = false;
    setState('error', 'MovieBox could not start. Use Start MovieBox to retry.');
  } else if (status === 'stopped') {
    movieboxRetry.hidden = false;
    setState('connected', 'MovieBox stopped. Start it again when ready.');
  }
}

function sendResize() {
  if (!sessionReady || !socket || socket.readyState !== WebSocket.OPEN) return;
  const cols = Math.max(20, Math.min(200, term.cols));
  const rows = Math.max(5, Math.min(80, term.rows));
  socket.send(JSON.stringify({ type: 'resize', cols, rows }));
}

function scheduleResize() {
  if (resizeTimer) clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    sendResize();
  }, 80);
}

function fitTerminal() {
  if (terminalElement.clientWidth <= 0 || terminalElement.clientHeight <= 0) return;
  try { fitAddon.fit(); } catch { return; }
  const cols = Math.max(20, Math.min(200, term.cols));
  const rows = Math.max(5, Math.min(80, term.rows));
  if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
  if (sessionReady) scheduleResize();
}

function scheduleFit() {
  if (fitFrame !== null) cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => {
    fitFrame = null;
    fitTerminal();
  });
}

function chunkUtf8(value) {
  const chunks = [];
  let chunk = '';
  let size = 0;
  for (const character of value) {
    const characterSize = encoder.encode(character).length;
    if (size + characterSize > MAX_INPUT_FRAME_BYTES && chunk) {
      chunks.push(chunk);
      chunk = '';
      size = 0;
    }
    chunk += character;
    size += characterSize;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function flushInput() {
  flushTimer = null;
  if (!sessionReady || !socket || socket.readyState !== WebSocket.OPEN) return;
  while (inputQueue.length && socket.bufferedAmount < MAX_WS_BUFFERED_BYTES) {
    const data = inputQueue.shift();
    queuedInputBytes -= encoder.encode(data).length;
    socket.send(JSON.stringify({ type: 'input', data }));
  }
  if (inputQueue.length) flushTimer = setTimeout(flushInput, 25);
}

function queueInput(data) {
  if (!sessionReady || !data) return;
  const chunks = chunkUtf8(data);
  const bytes = chunks.reduce((sum, chunk) => sum + encoder.encode(chunk).length, 0);
  if (queuedInputBytes + bytes > MAX_INPUT_QUEUE_BYTES) {
    inputQueue = [];
    queuedInputBytes = 0;
    term.write('\r\n\x1b[33m[input queue full; paste was dropped]\x1b[0m\r\n');
    return;
  }
  inputQueue.push(...chunks);
  queuedInputBytes += bytes;
  if (!flushTimer) flushInput();
}

function cleanupConnection({ nextState = 'disconnected', message = 'Disconnected.', clearTerminal = true } = {}) {
  connecting = false;
  clearSessionState({ clearTerminal });
  socket = null;
  terminalEnded = nextState === 'terminated';
  if (terminalEnded) hadPreviousSession = false;
  setState(nextState, message);
  if (!terminalEnded) scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer || document.visibilityState === 'hidden') return;
  const delay = Math.min(15_000, 1000 * (2 ** Math.min(reconnectAttempt, 4)));
  reconnectAttempt += 1;
  setState('reconnecting', `Connection closed. Reconnecting in ${Math.ceil(delay / 1000)}s…`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function handleServerMessage(event, connectionGeneration) {
  if (connectionGeneration !== generation) return;
  let message;
  try { message = JSON.parse(event.data); }
  catch { setState('error', 'The runner sent an invalid terminal message.'); return; }

  if (message.type === 'ready') {
    connecting = false;
    sessionReady = true;
    hadPreviousSession = true;
    terminalEnded = false;
    term.options.disableStdin = false;
    setState('connected', 'Terminal connected');
    reconnectAttempt = 0;
    fitTerminal();
    sendResize();
  } else if (message.type === 'output' && typeof message.data === 'string') {
    term.write(message.data);
  } else if (message.type === 'playback_ready' && typeof message.url === 'string') {
    console.debug('[quicktv-playback] event', {
      type: message.type, format: message.format || null, source: message.source || null, hasUrl: true, eventId: message.event_id || null
    });
    appendPlayback(message);
    startPlayback(message);
  } else if (message.type === 'playback_unavailable') {
    appendUnavailable(message);
  } else if (message.type === 'playback_revoked' && typeof message.event_id === 'string') {
    removePlaybackCard(message.event_id);
    if (playbackEvent === message.event_id) {
      playbackEvent = null;
      playbackCapabilities.delete(message.event_id);
      player.stop();
      playerSection.hidden = false;
      playerStatus.dataset.tone = 'error';
      try { sessionStorage.removeItem('quicktv.active-playback'); } catch {}
      playerStatus.textContent = message.reason === 'expired' ? 'The playback capability expired.'
        : message.reason === 'replaced' ? 'Playback was replaced by a newly selected movie.'
          : message.reason === 'playback_ended' ? 'Playback finished; the relay was released.'
            : 'The playback session was revoked.';
      console.debug('[quicktv-playback] revoke', { eventId: message.event_id });
    }

  } else if (message.type === 'terminated') {
    cleanupConnection({ nextState: 'terminated', message: `Session ended (${message.reason || 'terminated'}).` });
  } else if (message.type === 'error') {
    setState('error', typeof message.error === 'string' ? message.error : 'Terminal protocol error.');
  }
}

term.parser.registerOscHandler(777, (payload) => {
  const marker = payload.split(';');
  if (marker.length === 3 && marker[0] === 'quicktv' && marker[1] === 'moviebox') handleMovieboxStatus(marker[2]);
  return true;
});

async function connect() {
  if (connecting || sessionReady || socket) return;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  connecting = true;
  const connectionGeneration = ++generation;
  setState(hadPreviousSession ? 'reconnecting' : 'connecting', hadPreviousSession ? 'Requesting a fresh ticket to reconnect…' : 'Requesting a single-use session ticket…');
  clearSessionState();

  let ws;
  try {
    const response = await fetch('/api/terminal/ticket', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}', cache: 'no-store', credentials: 'same-origin'
    });
    if (connectionGeneration !== generation) return;
    if (!response.ok) {
      throw new Error(`Could not create a terminal ticket (HTTP ${response.status}).`);
    }
    const ticket = await response.json();
    if (connectionGeneration !== generation) return;
    const wsUrl = new URL(ticket.websocketPath, window.location.href);
    wsUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(wsUrl);
    socket = ws;
    setState('authenticating', 'Redeeming connection ticket…');
    ws.addEventListener('open', () => {
      if (connectionGeneration !== generation || socket !== ws) return;
      setState('authenticating', 'Redeeming connection ticket…');
      ws.send(JSON.stringify({ type: 'auth', ticket: ticket.ticket }));
    });
    ws.addEventListener('message', (incoming) => handleServerMessage(incoming, connectionGeneration));
    ws.addEventListener('error', () => {
      if (connectionGeneration !== generation) return;
      setState('error', 'WebSocket connection failed. Connect again for a fresh ticket.');
    });
    ws.addEventListener('close', (closed) => {
      if (connectionGeneration !== generation || socket !== ws) return;
      const message = terminalEnded ? connection.textContent : closed.code === 4401
        ? 'Ticket expired. Requesting a fresh ticket…'
        : closed.code === 4409 ? 'A terminal session is already active.'
          : state === 'error' ? connection.textContent : 'Connection closed. Connect again for a fresh ticket.';
      const nextState = terminalEnded ? 'terminated' : state === 'error' ? 'error' : 'disconnected';
      cleanupConnection({ nextState, message });
    });
  } catch (error) {
    if (connectionGeneration !== generation) return;
    connecting = false;
    socket = null;
    clearSessionState();
    setState('error', `${error.message || 'Could not connect to the runner.'} Retrying…`);
    scheduleReconnect();
  }
}

term.onData(queueInput);
movieboxRetry.addEventListener('click', () => {
  if (!sessionReady) return;
  movieboxRetry.hidden = true;
  setState('starting', 'Starting MovieBox...');
  queueInput('moviebox\r');
});
playerStop.addEventListener('click', () => {
  player.stop();
  playbackEvent = null;
  try { sessionStorage.removeItem('quicktv.active-playback'); } catch {}
  playerStatus.dataset.tone = 'info';
  playerStatus.textContent = 'Playback stopped.';
});
term.onResize(() => { if (sessionReady) scheduleResize(); });
window.addEventListener('resize', scheduleFit);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !connecting && !sessionReady && !socket) {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connect();
  }
});
if ('ResizeObserver' in window) new ResizeObserver(scheduleFit).observe(terminalElement);
scheduleFit();
try {
  const savedPlayback = JSON.parse(sessionStorage.getItem('quicktv.active-playback') || 'null');
  if (savedPlayback && Date.parse(savedPlayback.expires_at) > Date.now()) {
    appendPlayback(savedPlayback);
    startPlayback(savedPlayback);
  }
} catch {
  console.warn('[quicktv-playback] could not restore saved playback state');
}
connect();
