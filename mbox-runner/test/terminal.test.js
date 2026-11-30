'use strict';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createRunnerServer } = require('../src/server');

const TOKEN = 'test-token-for-terminal-integration';
let app;
let baseUrl;
let wsUrl;

before(async () => {
  process.env.RUNNER_TEST_TOKEN = TOKEN;
  app = createRunnerServer();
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
  await ready;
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

test('ticket endpoint requires the existing bearer token', async () => {
  const unauthenticated = await issueTicket(null);
  assert.equal(unauthenticated.response.status, 401);
  const incorrect = await issueTicket('wrong-token');
  assert.equal(incorrect.response.status, 401);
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
  await new Promise((resolve) => setTimeout(resolve, 30));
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
