'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createRunnerServer } = require('../src/server');
const {
  activeDownloadTimeoutDelay,
  downloadStorageLimit
} = require('../src/services/terminal');

const TOKEN = 'test-token-for-terminal-integration';
let app;
let baseUrl;
let wsUrl;

before(async () => {
  process.env.RUNNER_TEST_TOKEN = TOKEN;
  app = createRunnerServer({ openAccessMode: true });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = `ws://127.0.0.1:${address.port}/ws/terminal`;
});

after(async () => {
  app.terminal.shutdown();
  if (app.server.listening) {
    app.server.close();
    await once(app.server, 'close');
  }
  delete process.env.RUNNER_TEST_TOKEN;
});

async function issueTicket(token = TOKEN) {
  const response = await fetch(`${baseUrl}/api/terminal/ticket`, {
    method: 'POST',
    headers: token ? { authorization: `Bearer ${token}` } : {}
  });
  return { response, body: await response.json() };
}

async function connect(ticket) {
  const ws = new WebSocket(wsUrl);
  await once(ws, 'open');
  const ready = waitMessage(ws, (message) => message.type === 'ready');
  ws.send(JSON.stringify({ type: 'auth', ticket }));
  ws.readyMessage = await ready;
  return ws;
}

function waitMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off('message', listener);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const listener = (data) => {
      const message = JSON.parse(data.toString());
      if (!predicate(message)) return;
      clearTimeout(timeout);
      ws.off('message', listener);
      resolve(message);
    };
    ws.on('message', listener);
  });
}

function waitClose(ws) {
  return once(ws, 'close');
}

test('download storage limits preserve a reserve and active downloads extend the session lease', () => {
  const gibibyte = 1024 ** 3;
  const now = Date.now();
  assert.equal(downloadStorageLimit(20 * gibibyte), 7 * gibibyte);
  assert.equal(downloadStorageLimit(512 * 1024 ** 2), 256 * 1024 ** 2);
  assert.equal(downloadStorageLimit(100 * 1024 ** 2), 0);
  assert.equal(activeDownloadTimeoutDelay({
    downloadStartedAt: now - 60_000,
    downloadLeaseUntil: now + 30_000
  }, now), 30_000);
});

test('open-access mode issues a ticket without a runner token', async () => {
  const { response, body } = await issueTicket(null);
  assert.equal(response.status, 201);
  assert.equal(typeof body.ticket, 'string');
  assert.equal(body.websocketPath, '/ws/terminal');
});

test('restricted mode still requires a valid runner token when open access is disabled', async (t) => {
  const restricted = createRunnerServer({ openAccessMode: false });
  restricted.server.listen(0, '127.0.0.1');
  await once(restricted.server, 'listening');
  t.after(async () => {
    restricted.terminal.shutdown();
    restricted.server.close();
    await once(restricted.server, 'close');
  });
  const url = `http://127.0.0.1:${restricted.server.address().port}/api/terminal/ticket`;
  const missing = await fetch(url, { method: 'POST', body: '{}' });
  assert.equal(missing.status, 401);
  const accepted = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(accepted.status, 201);
});

test('ticket expiry and per-peer issuance rate limits are enforced', async () => {
  const issued = app.terminal.issueTicket('expiry-test');
  const digest = crypto.createHash('sha256').update(issued.body.ticket).digest('hex');
  app.terminal.tickets.get(digest).expiresAt = Date.now() - 1;
  assert.equal(app.terminal.redeemTicket(issued.body.ticket), false);
  const expiredSocket = new WebSocket(wsUrl);
  await once(expiredSocket, 'open');
  expiredSocket.send(JSON.stringify({ type: 'auth', ticket: issued.body.ticket }));
  assert.equal((await waitClose(expiredSocket))[0], 4401);
  app.terminal.ticketRates.delete('rate-test');
  for (let index = 0; index < 10; index += 1) assert.equal(app.terminal.issueTicket('rate-test').status, 201);
  assert.equal(app.terminal.issueTicket('rate-test').status, 429);
});

test('WebSocket without a valid first-message ticket cannot create a PTY', async () => {
  const ws = new WebSocket(wsUrl);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', ticket: 'not-a-valid-ticket' }));
  const [code] = await waitClose(ws);
  assert.equal(code, 4401);
  assert.equal(app.terminal.activeSession, null);
});

test('ticket is redeemed once and starts only the fixed terminal console', async () => {
  const { response, body } = await issueTicket();
  assert.equal(response.status, 201);
  assert.equal(body.websocketPath, '/ws/terminal');
  assert.equal(typeof body.ticket, 'string');
  assert.equal(JSON.stringify(body).includes(TOKEN), false);

  const ws = await connect(body.ticket);
  assert.equal(app.terminal.activeSession.pty.cols, 80);
  assert.match(ws.readyMessage.downloadDirectory, /\/Downloads\/MovieBox-TUI$/);
  assert.equal(ws.readyMessage.downloadStorageLimitBytes, app.terminal.activeSession.downloadStorageLimitBytes);
  assert.equal(ws.readyMessage.downloadToken.length, 43);
  const downloadAccess = await fetch(`${baseUrl}/api/downloads/access`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ws.readyMessage.downloadToken}` }
  });
  assert.equal(downloadAccess.status, 204);
  assert.match(downloadAccess.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const downloadListing = await fetch(`${baseUrl}/api/downloads`, {
    headers: { cookie: downloadAccess.headers.get('set-cookie').split(';', 1)[0] }
  });
  assert.equal(downloadListing.status, 200);
  assert.equal((await downloadListing.json()).directory, ws.readyMessage.downloadDirectory);
  const incompleteFile = path.join(ws.readyMessage.downloadDirectory, 'cancelled-movie.mp4.part');
  await fs.writeFile(incompleteFile, 'partial download');
  const second = new WebSocket(wsUrl);
  await once(second, 'open');
  second.send(JSON.stringify({ type: 'auth', ticket: body.ticket }));
  const [closeCode] = await waitClose(second);
  assert.equal(closeCode, 4401);

  const output = waitMessage(ws, (message) => message.type === 'output' && /Darwin|Linux/.test(message.data));
  ws.send(JSON.stringify({ type: 'input', data: 'uname\r' }));
  const result = await output;
  assert.match(result.data, /Darwin|Linux/);
  ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 40 }));
  const resized = waitMessage(ws, (message) => message.type === 'output' && message.data.includes('100x40'));
  ws.send(JSON.stringify({ type: 'input', data: 'size\r' }));
  await resized;

  const terminated = waitMessage(ws, (message) => message.type === 'terminated');
  ws.send(JSON.stringify({ type: 'terminate' }));
  assert.equal((await terminated).reason, 'client_terminated');
  await waitClose(ws);
  const endedDownloads = await fetch(`${baseUrl}/api/downloads`, {
    headers: { cookie: downloadAccess.headers.get('set-cookie').split(';', 1)[0] }
  });
  assert.equal(endedDownloads.status, 410);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(app.terminal.activeSession, null);
  await assert.rejects(fs.stat(incompleteFile), { code: 'ENOENT' });
});

test('simultaneous authenticated reconnects can create only one PTY session', async () => {
  const tickets = await Promise.all([issueTicket(), issueTicket()]);
  const sockets = [new WebSocket(wsUrl), new WebSocket(wsUrl)];
  await Promise.all(sockets.map((ws) => once(ws, 'open')));
  const ready = sockets.map((ws) => waitMessage(ws, (message) => message.type === 'ready'));
  ready.forEach((promise) => promise.catch(() => {}));
  const closed = sockets.map(waitClose);
  sockets.forEach((ws, index) => ws.send(JSON.stringify({ type: 'auth', ticket: tickets[index].body.ticket })));

  const winnerIndex = await Promise.race(ready.map((promise, index) => promise.then(() => index)));
  const loserIndex = 1 - winnerIndex;
  assert.ok(app.terminal.activeSession?.pty);
  assert.equal(app.terminal.sessionStarting, false);
  const [closeCode] = await closed[loserIndex];
  assert.ok([1013, 4409].includes(closeCode));

  const terminated = waitMessage(sockets[winnerIndex], (message) => message.type === 'terminated');
  sockets[winnerIndex].send(JSON.stringify({ type: 'terminate' }));
  await terminated;
  await closed[winnerIndex];
  assert.equal(app.terminal.activeSession, null);
});

test('invalid messages close the authenticated session and clean up its PTY', async () => {
  const { body } = await issueTicket();
  const ws = await connect(body.ticket);
  const closed = waitClose(ws);
  ws.send(JSON.stringify({ type: 'execute', command: 'whoami' }));
  const [code] = await closed;
  assert.equal(code, 1008);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(app.terminal.activeSession, null);
});

test('disconnect terminates the PTY and clears its temporary session', async () => {
  const { body } = await issueTicket();
  const ws = await connect(body.ticket);
  const session = app.terminal.activeSession;
  ws.close();
  await waitClose(ws);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(app.terminal.activeSession, null);
  assert.equal(session.finished, true);
});

test('session limit returns an authenticated busy response to a second ticket', async () => {
  const { body } = await issueTicket();
  const ws = await connect(body.ticket);
  const secondTicket = await issueTicket();
  const second = new WebSocket(wsUrl);
  await once(second, 'open');
  second.send(JSON.stringify({ type: 'auth', ticket: secondTicket.body.ticket }));
  const [code] = await waitClose(second);
  assert.equal(code, 4409);
  ws.send(JSON.stringify({ type: 'terminate' }));
  await waitClose(ws);
});

test('service shutdown terminates its active PTY session', async () => {
  const { body } = await issueTicket();
  const ws = await connect(body.ticket);
  const closed = waitClose(ws);
  app.terminal.shutdown();
  await closed;
  assert.equal(app.terminal.activeSession, null);
});

test('terminal output frames are bounded and cumulative output does not terminate a healthy session', async (t) => {
  const service = new (require('../src/services/terminal').TerminalService)();
  t.after(() => service.shutdown());
  const frames = [];
  const ws = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(frame, callback) {
      const size = Buffer.byteLength(frame);
      this.bufferedAmount += size;
      frames.push(JSON.parse(frame));
      setImmediate(() => {
        this.bufferedAmount -= size;
        callback?.();
      });
    },
    close() { this.readyState = WebSocket.CLOSED; }
  };
  const session = {
    finished: false, ws, timers: [], outputQueue: [], queuedOutputBytes: 0,
    sendingOutput: false, home: '/tmp/mbox-terminal-output-test'
  };
  service.activeSession = session;
  service.queueTerminalOutput(session, 'x'.repeat(256 * 1024));
  while (session.outputQueue.length || session.sendingOutput) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(session.finished, false);
  assert.ok(frames.length > 1);
  assert.ok(frames.every((frame) => Buffer.byteLength(frame.data) <= 16 * 1024));
  assert.equal(frames.map((frame) => frame.data).join('').length, 256 * 1024);
});
