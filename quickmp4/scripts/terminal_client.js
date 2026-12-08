#!/usr/bin/env node
'use strict';

const { WebSocket } = require('ws');

async function main() {
  const base = process.env.RUNNER_URL || 'http://127.0.0.1:3000';
  const token = process.env.RUNNER_TEST_TOKEN;
  if (!token) throw new Error('Set RUNNER_TEST_TOKEN in the environment.');

  const response = await fetch(`${base.replace(/\/$/, '')}/api/terminal/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(120_000)
  });
  if (!response.ok) throw new Error(`Ticket request failed with HTTP ${response.status}.`);
  const { ticket, websocketPath } = await response.json();
  const wsUrl = new URL(base);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.pathname = websocketPath;
  wsUrl.search = '';
  wsUrl.hash = '';

  const ws = new WebSocket(wsUrl);
  let rawInput = false;
  const restoreTerminal = () => {
    if (rawInput && process.stdin.isTTY) process.stdin.setRawMode(false);
    rawInput = false;
  };
  const terminate = () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'terminate' }));
  };

  ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', ticket })));
  ws.on('message', (data) => {
    let message;
    try { message = JSON.parse(data.toString()); }
    catch { process.stderr.write('\nReceived an invalid server message.\n'); ws.close(); return; }
    if (message.type === 'output') process.stdout.write(message.data);
    else if (message.type === 'ready') {
      process.stderr.write('\nConnected. Use the fixed commands shown by the terminal; press Ctrl-] to end the session.\n');
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(true);
        rawInput = true;
        ws.send(JSON.stringify({ type: 'resize', cols: process.stdout.columns, rows: process.stdout.rows }));
      }
      process.stdin.resume();
    } else if (message.type === 'error') process.stderr.write(`\n${message.error}\n`);
    else if (message.type === 'terminated') process.stderr.write(`\nSession ended (${message.reason}).\n`);
  });
  ws.on('error', (error) => process.stderr.write(`\nWebSocket error: ${error.message}\n`));
  ws.on('close', () => {
    restoreTerminal();
    process.stdin.pause();
  });
  process.stdin.on('data', (chunk) => {
    if (chunk.includes(0x1d)) {
      terminate();
      return;
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data: chunk.toString('utf8') }));
  });
  process.stdout.on('resize', () => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols: process.stdout.columns, rows: process.stdout.rows }));
  });
  process.on('SIGINT', terminate);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
