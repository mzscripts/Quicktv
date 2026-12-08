'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { serveStatic } = require('../src/server');

test('static xterm application assets are served with restrictive headers and traversal is not mapped', async () => {
  const response = {
    headers: null, status: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; }
  };
  assert.equal(await serveStatic('/', response), true);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-security-policy'], /script-src 'self'/);
  assert.match(response.body.toString(), /\/assets\/app\.js/);
  assert.equal(await serveStatic('/assets/app.js', response), true);
  assert.equal(response.status, 200);
  assert.match(response.body.toString(), /@xterm\/xterm|xterm/i);
  assert.equal(await serveStatic('/assets/app.css', response), true);
  assert.equal(response.status, 200);
  assert.equal(await serveStatic('/..%2f.env', response), false);
  assert.equal(await serveStatic('/src/server.js', response), false);
});

test('browser auto-connects without user-entered terminal credentials', async () => {
  const source = await fs.readFile(require.resolve('../frontend/app.js'), 'utf8');
  assert.match(source, /from '@xterm\/xterm'/);
  assert.match(source, /from '@xterm\/addon-fit'/);
  assert.match(source, /term\.onData\(queueInput\)/);
  assert.match(source, /term\.write\(message\.data\)/);
  assert.match(source, /type: 'auth', ticket: ticket\.ticket/);
  assert.match(source, /fetch\('\/api\/terminal\/ticket'/);
  assert.match(source, /scheduleReconnect\(\)/);
  assert.match(source, /connect\(\);\s*$/);
  assert.match(source, /downloadToken/);
  assert.match(source, /authorization:\s*`Bearer \$\{token\}`/);
  assert.doesNotMatch(source, /RUNNER_TEST_TOKEN|tokenInput|#token/);
  assert.match(source, /type: 'input', data/);
  assert.match(source, /type: 'resize', cols, rows/);
  assert.match(source, /new ResizeObserver/);
  assert.match(source, /playback_revoked/);
  assert.match(source, /message\.expires_at/);
  assert.match(source, /registerOscHandler\(777/);
  assert.match(source, /\/renew/);
  assert.match(source, /quicktv\.active-playback/);
  assert.match(source, /status === 'started'/);
  assert.match(source, /MovieBox process started/);
  assert.doesNotMatch(source, /MovieBox ready/);
  assert.doesNotMatch(source.match(/function clearSessionState\([\s\S]*?\n\}/)?.[0] || '', /clearPlaybackLinks/);
  assert.doesNotMatch(source, /\.innerHTML\s*=/);
  const html = await fs.readFile(require.resolve('../public/index.html'), 'utf8');
  assert.doesNotMatch(html, /Runner access token|id="token"|id="connect"|id="disconnect"/i);
  assert.match(html, /MovieBox starts automatically/);
  assert.doesNotMatch(html, /Type help, then moviebox/);
  const consoleSource = await fs.readFile(require.resolve('../src/terminal/console.js'), 'utf8');
  assert.match(consoleSource, /launchMoviebox\(\);\s*$/);
  assert.doesNotMatch(consoleSource, /Authenticated terminal ready\. Type help/);
  const bundle = await fs.readFile(require.resolve('../public/assets/app.js'), 'utf8');
  assert.match(bundle, /downloadToken/);
  assert.doesNotMatch(bundle, /RUNNER_TEST_TOKEN|tokenInput|#token/);
});

test('playback panel safely opens and copies exact URLs and retains multiple events', async () => {
  class FakeNode {
    constructor(tag = 'div') { this.tagName = tag; this.children = []; this.listeners = {}; this.textContent = ''; this.disabled = false; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    append(...nodes) { this.children.push(...nodes); }
    prepend(node) { this.children.unshift(node); }
    setAttribute(name, value) { this[name] = value; }
    dispatch(name) { return this.listeners[name]?.(); }
  }
  const document = { createElement: (tag) => new FakeNode(tag) };
  const playbackList = new FakeNode('ol');
  const opened = []; const copied = []; let count = 0;
  const { appendPlayback, appendUnavailable } = await import(pathToFileURL(require.resolve('../frontend/playback.mjs')));
  const first = 'https://media.example/movie.mp4?sig=a%2Fb&x=1';
  const second = 'https://media.example/live.m3u8?signature=two';
  const options = { document, window: { open: (...args) => opened.push(args) }, clipboard: { writeText: async (url) => copied.push(url) }, playbackList, onCount: () => { count += 1; } };
  const firstCard = appendPlayback({ url: first, format: 'mp4', captured_at: '2026-12-01T12:00:00.000Z' }, options);
  const secondCard = appendPlayback({ url: second, format: 'hls', captured_at: '2026-12-01T12:01:00.000Z' }, options);
  assert.deepEqual(playbackList.children, [secondCard, firstCard]);
  const link = firstCard.children[1];
  assert.equal(link.textContent, first);
  assert.equal(link.href, first);
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
  const [open, copy, feedback] = firstCard.children[2].children;
  open.dispatch('click');
  await copy.dispatch('click');
  assert.deepEqual(opened[0], [first, '_blank', 'noopener,noreferrer']);
  assert.deepEqual(copied, [first]);
  assert.equal(feedback.textContent, 'Copied');
  const unsafe = 'javascript:alert(1)<img src=x>';
  const unsafeCard = appendPlayback({ url: unsafe }, options);
  assert.equal(unsafeCard.children[1].tagName, 'span');
  assert.equal(unsafeCard.children[1].textContent, unsafe);
  assert.equal(unsafeCard.children[2].children[0].disabled, true);
  const relayCard = appendPlayback({ url: 'http://localhost:3000/playback/capability/https/cdn.example/a.mpd', source: 'moviebox_streamrelay' }, options);
  assert.equal(relayCard.children[1].textContent, 'VLC link — paste into your local VLC');
  assert.equal(relayCard.children[2].textContent, 'http://localhost:3000/playback/capability/https/cdn.example/a.mpd');
  appendUnavailable({ reason: 'sidecar_url' }, options);
  assert.equal(count, 5);
  assert.equal(playbackList.children.length, 5);
});
