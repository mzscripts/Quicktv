'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { spawn } = require('node:child_process');

const SHIM_PATH = path.join(__dirname, '..', 'scripts', 'vlc_shim_capture.js');

async function runShim(args, captureDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SHIM_PATH, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: captureDir ? { ...process.env, MOVIEBOX_CAPTURE_DIR: captureDir } : process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    child.on('error', reject);
  });
}

async function readResult(dir) {
  const entries = await fs.readdir(dir).catch(() => []);
  if (entries.length === 0) return null;
  const latest = entries.sort().pop();
  const content = await fs.readFile(path.join(dir, latest), 'utf8');
  await fs.rm(path.join(dir, latest), { force: true });
  return JSON.parse(content);
}

async function makeCaptureDir(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'moviebox-shim-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('vlc shim captures stream URL with redacted query params', async (t) => {
  const directory = await makeCaptureDir(t);
  await runShim(['--http-referrer=https://example.com/', 'https://stream.example.com/video.mpd?token=abc123'], directory);
  const result = await readResult(directory);
  assert.ok(result, 'result file should exist');
  assert.equal(result.rawUrlPresent, true);
  assert.ok(result.url.includes('[query-redacted]'), 'URL query should be redacted: ' + result.url);
  assert.ok(!result.url.includes('token=abc123'), 'token should not appear in redacted URL');
});

test('vlc shim captures referer header with redacted value', async (t) => {
  const directory = await makeCaptureDir(t);
  await runShim(['--http-referrer=https://example.com/', 'https://stream.example.com/stream.m3u8'], directory);
  const result = await readResult(directory);
  assert.ok(result);
  assert.equal(result.rawHeadersPresent, true);
  assert.equal(result.headers.length, 1);
  assert.equal(result.headers[0].name, 'referer');
  assert.equal(result.headers[0].value, '[REDACTED]');
});

test('vlc shim captures quality via --adaptive-maxheight', async (t) => {
  const directory = await makeCaptureDir(t);
  await runShim(['--adaptive-maxheight=1080', 'https://stream.example.com/stream.mpd'], directory);
  const result = await readResult(directory);
  assert.ok(result);
  assert.equal(result.quality, 1080);
});

test('vlc shim captures subtitle path and marks it redacted', async (t) => {
  const directory = await makeCaptureDir(t);
  await runShim(['--sub-file=/tmp/subs/movie.srt', 'https://stream.example.com/stream.m3u8'], directory);
  const result = await readResult(directory);
  assert.ok(result);
  assert.equal(result.rawSubtitlePresent, true);
  assert.equal(result.subtitle, '[REDACTED]');
});

test('vlc shim exits with code 0 and does not launch a player', async (t) => {
  const res = await runShim(['https://stream.example.com/stream.m3u8']);
  assert.equal(res.code, 0);
  assert.ok(res.stdout.includes('"status":"captured"'));
  const output = JSON.parse(res.stdout);
  await fs.rm(output.result, { force: true });
});

test('vlc shim handles multiple arguments safely', async (t) => {
  const directory = await makeCaptureDir(t);
  await runShim([
    '--width=1280', '--height=720', '--no-one-instance',
    '--network-caching=3000', '--file-caching=3000',
    '--http-reconnect', '--adaptive-logic=predictive',
    '--adaptive-maxheight=720', '--start-time=60',
    '--http-referrer=https://example.com/',
    '--http-user-agent=Mozilla/5.0',
    '--sub-file=/tmp/subs/sub.srt',
    'https://stream.example.com/video.mpd?token=xyz',
  ], directory);
  const result = await readResult(directory);
  assert.ok(result);
  assert.equal(result.argCount, 13);
  assert.equal(result.quality, 720);
  assert.equal(result.resumeSeconds, 60);
  assert.ok(result.windowSize);
  assert.equal(result.windowSize.width, '1280');
  assert.equal(result.windowSize.height, '720');
  assert.equal(result.rawHeadersPresent, true);
  assert.equal(result.headers.length, 2);
  assert.equal(result.rawSubtitlePresent, true);
  assert.ok(result.url.includes('[query-redacted]'));
});

test('vlc shim cleans up temp subtitle files referenced in args', async (t) => {
  const directory = await makeCaptureDir(t);
  const tmpSub = path.join(os.tmpdir(), 'moviebox-shim-test-sub.srt');
  await fs.writeFile(tmpSub, 'test subtitle content', { mode: 0o600 });
  await runShim(['--sub-file=' + tmpSub, 'https://stream.example.com/stream.m3u8'], directory);
  const result = await readResult(directory);
  assert.ok(result);
  // The temp file should have been cleaned up by the shim
  const exists = await fs.stat(tmpSub).then(() => true).catch(() => false);
  assert.equal(exists, false, 'temp subtitle file should be cleaned up');
  await fs.rm(tmpSub, { force: true }).catch(() => {});
});
