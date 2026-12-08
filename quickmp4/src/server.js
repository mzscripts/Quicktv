'use strict';

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { isAuthorized } = require('./auth');
const { health } = require('./routes/health');
const { diagnostics } = require('./routes/test');
const { runOne } = require('./services/safe-commands');
const { TerminalService } = require('./services/terminal');

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const SERVICE = 'mbox-runner';
const VERSION = require('../package.json').version;
// Open access is deliberately opt-in; an absent or unrecognized value stays restricted.
const OPEN_ACCESS_MODE = process.env.OPEN_ACCESS_MODE === 'true';
const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/assets/app.js', ['assets/app.js', 'text/javascript; charset=utf-8']],
  ['/assets/app.css', ['assets/app.css', 'text/css; charset=utf-8']]
]);

async function serveStatic(pathname, response) {
  const entry = PUBLIC_FILES.get(pathname);
  if (!entry) return false;
  const filename = path.join(__dirname, '..', 'public', entry[0]);
  try {
    let body = await fs.readFile(filename);
    let workerConnectOrigin = '';
    if (pathname === '/') {
      const transport = process.env.VITE_PLAYBACK_TRANSPORT === 'worker' ? 'worker' : 'legacy';
      const workerUrl = typeof process.env.VITE_MEDIA_WORKER_URL === 'string' ? process.env.VITE_MEDIA_WORKER_URL : '';
      let workerOrigin = '';
      try {
        const parsed = new URL(workerUrl);
        if (['http:', 'https:'].includes(parsed.protocol)) workerOrigin = parsed.origin;
      } catch {}
      workerConnectOrigin = workerOrigin ? ` ${workerOrigin}` : '';
      const html = body.toString('utf8')
        .replace(/<meta name="quicktv-playback-transport" content="[^"]*">/, `<meta name="quicktv-playback-transport" content="${transport}">`)
        .replace(/<meta name="quicktv-media-worker-url" content="[^"]*">/, `<meta name="quicktv-media-worker-url" content="${workerUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}">`);
      body = Buffer.from(html);
    }
    response.writeHead(200, {
      'content-type': entry[1], 'content-length': body.length, 'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:${workerConnectOrigin}; img-src 'self' data:; media-src 'self' blob: ${workerConnectOrigin}; base-uri 'none'; frame-ancestors 'none'`,
      'permissions-policy': 'camera=(), microphone=(), geolocation=()'
    });
    response.end(body);
    return true;
  } catch {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end('Not found');
    return true;
  }
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'permissions-policy': 'camera=(), microphone=(), geolocation=()'
  });
  response.end(body);
}

function readJson(request, limit = 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let oversized = false;
    request.on('data', (chunk) => {
      if (oversized) return;
      size += chunk.length;
      if (size > limit) {
        oversized = true;
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (size === 0) return resolve(null);
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Malformed JSON request body'), { status: 400 })); }
    });
    request.on('error', reject);
  });
}

function createRunnerServer({ openAccessMode = OPEN_ACCESS_MODE } = {}) {
  const terminal = new TerminalService();
  if (!terminal.playbackRelay.origin) {
    process.stderr.write('Browser playback relay is disabled: set PLAYBACK_PUBLIC_ORIGIN to the address you open this page at\n');
  }
  const server = http.createServer(async (request, response) => {
  const started = Date.now();
  let url;
  try { url = new URL(request.url, 'http://localhost'); }
  catch { send(response, 400, { error: 'Bad request' }); return; }
  // Playback paths contain temporary bearer capabilities; never put them in logs.
  const loggedPath = url.pathname.startsWith('/playback/') ? '/playback/[capability]'
    : url.pathname.startsWith('/api/downloads') ? '/api/downloads' : url.pathname;
  response.on('finish', () => process.stdout.write(`${request.method} ${loggedPath} ${response.statusCode} ${Date.now() - started}ms\n`));

  try {
    if (request.method === 'GET' && url.pathname === '/') {
      await serveStatic('/', response);
      return;
    }
    if (url.pathname.startsWith('/playback/')) {
      await terminal.handlePlaybackRequest(request, response);
      return;
    }
    if (url.pathname.startsWith('/api/downloads')) {
      await terminal.handleDownloadsRequest(request, response, url.pathname);
      return;
    }
    if (request.method === 'GET' && await serveStatic(url.pathname, response)) return;
    if (request.method === 'GET' && url.pathname === '/health') {
      send(response, 200, health());
      return;
    }
    if ((request.method === 'POST' && url.pathname === '/api/terminal/ticket') || (request.method === 'POST' && url.pathname === '/api/test') || (request.method === 'GET' && url.pathname === '/api/info')) {
      const isTicketRequest = request.method === 'POST' && url.pathname === '/api/terminal/ticket';
      if ((!isTicketRequest || !openAccessMode) && !isAuthorized(request)) {
        send(response, 401, { error: 'Unauthorized' });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/terminal/ticket') {
        const contentType = request.headers['content-type'];
        if (contentType && !contentType.toLowerCase().startsWith('application/json')) {
          send(response, 415, { error: 'Content-Type must be application/json' });
          return;
        }
        const body = await readJson(request);
        if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
          send(response, 400, { error: 'JSON body must be an object' });
          return;
        }
        const result = terminal.issueTicket(request.socket.remoteAddress || 'unknown');
        send(response, result.status, result.body);
        return;
      }
      if (request.method === 'POST') {
        const contentType = request.headers['content-type'];
        if (contentType && !contentType.toLowerCase().startsWith('application/json')) {
          send(response, 415, { error: 'Content-Type must be application/json' });
          return;
        }
        const body = await readJson(request);
        if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
          send(response, 400, { error: 'JSON body must be an object' });
          return;
        }
        send(response, 200, await diagnostics());
        return;
      }
      const python = await runOne({ name: 'python3 --version', file: 'python3', args: ['--version'] });
      send(response, 200, {
        platform: os.platform(), architecture: os.arch(), nodeVersion: process.version,
        pythonVersion: (python.stdout || python.stderr).trim() || null,
        uptime: process.uptime()
      });
      return;
    }
    send(response, 404, { error: 'Not found' });
  } catch (error) {
    if (!response.headersSent && !response.destroyed) send(response, error.status || 500, { error: error.status ? error.message : 'Internal server error' });
    if (!error.status) process.stderr.write(`Request failed: ${error.message}\n`);
  }
});

server.headersTimeout = 10000;
server.requestTimeout = 10000;
server.keepAliveTimeout = 5000;
  server.on('upgrade', (request, socket, head) => terminal.handleUpgrade(request, socket, head));
  return { server, terminal };
}

if (require.main === module) {
  const { server, terminal } = createRunnerServer();
  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`Received ${signal}; shutting down\n`);
    terminal.shutdown();
    server.close((error) => {
      if (error) {
        process.stderr.write(`Shutdown failed: ${error.message}\n`);
        process.exitCode = 1;
      }
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  server.listen(PORT, '0.0.0.0', () => process.stdout.write(`${SERVICE} listening on 0.0.0.0:${PORT}\n`));
}

module.exports = { createRunnerServer, serveStatic, PUBLIC_FILES };
