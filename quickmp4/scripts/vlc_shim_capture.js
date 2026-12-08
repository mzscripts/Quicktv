#!/usr/bin/env node
'use strict';

/**
 * VLC-compatible shim for MovieBox-TUI playback interception experiment.
 * Captures arguments MovieBox-TUI would pass to VLC, without launching a player.
 */

const fs = require('fs/promises');
const os = require('node:os');
const path = require('node:path');

const RESULT_DIR = process.env.MOVIEBOX_CAPTURE_DIR || path.join(os.tmpdir(), 'moviebox-shim-results');

function redactValue(value) {
  if (typeof value !== 'string') return value;
  try {
    const u = new URL(value);
    const hadQuery = Boolean(u.search);
    const hadCredentials = Boolean(u.username || u.password);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    let safe = u.toString();
    if (hadCredentials) safe += ' [credentials-redacted]';
    if (hadQuery) safe += ' [query-redacted]';
    return safe;
  } catch {}
  return value;
}

function parseVlcArgs(argv) {
  const args = argv.slice(2);
  const result = {
    executable: null, args: [], redactedArgs: [], url: null, redactedUrl: null,
    headers: [], redactedHeaders: [], subtitle: null, redactedSubtitle: null,
    quality: null, resumeSeconds: null, windowSize: null, sidecar: false,
    cleanupFiles: [],
  };
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    result.args.push(arg); result.redactedArgs.push(arg);
    if (arg === '--width' || arg === '--height') {
      const val = args[i + 1];
      if (val !== undefined) { result.args.push(val); result.redactedArgs.push(val); i += 2; continue; }
    } else if (arg.startsWith('--width=')) { result.windowSize = { width: arg.split('=')[1] }; }
    else if (arg.startsWith('--height=')) {
      if (result.windowSize) result.windowSize.height = arg.split('=')[1];
      else result.windowSize = { height: arg.split('=')[1] };
    } else if (arg === '--http-referrer' || arg === '--http-user-agent') {
      const val = args[i + 1];
      if (val !== undefined) {
        result.headers.push({ name: arg.replace('--', ''), value: val });
        result.redactedHeaders.push({ name: arg.replace('--', ''), value: '[REDACTED]' });
        i += 2; continue;
      }
    } else if (arg.startsWith('--http-referrer=')) {
      const val = arg.split('=').slice(1).join('=');
      result.headers.push({ name: 'referer', value: val });
      result.redactedHeaders.push({ name: 'referer', value: '[REDACTED]' });
    } else if (arg.startsWith('--http-user-agent=')) {
      const val = arg.split('=').slice(1).join('=');
      result.headers.push({ name: 'user-agent', value: val });
      result.redactedHeaders.push({ name: 'user-agent', value: '[REDACTED]' });
    } else if (arg === '--sub-file') {
      const val = args[i + 1];
      if (val !== undefined) { result.subtitle = val; result.redactedSubtitle = '[REDACTED]'; result.cleanupFiles.push(val); i += 2; continue; }
    } else if (arg.startsWith('--sub-file=')) {
      result.subtitle = arg.split('=').slice(1).join('='); result.redactedSubtitle = '[REDACTED]'; result.cleanupFiles.push(result.subtitle);
    } else if (arg.startsWith('--adaptive-maxheight=')) {
      result.quality = parseInt(arg.split('=')[1], 10) || null;
    } else if (arg.startsWith('--start-time=')) {
      result.resumeSeconds = parseInt(arg.split('=')[1], 10) || null;
    } else if (arg === '--proxy-for-vlc') { result.sidecar = true; }
    else if (!arg.startsWith('--') && !result.url) { result.url = arg; result.redactedUrl = redactValue(arg); }
    i += 1;
  }
  if (!result.url && args.length > 0) {
    const last = args[args.length - 1];
    if (!last.startsWith('--') && !last.startsWith('-')) { result.url = last; result.redactedUrl = redactValue(last); }
  }
  return result;
}

async function writeResult(result) {
  await fs.mkdir(RESULT_DIR, { recursive: true, mode: 0o700 });
  const stamp = Date.now().toString(36);
  const pid = process.pid;
  const resultPath = path.join(RESULT_DIR, `playback_${pid}_${stamp}.json`);
  const output = {
    capturedAt: new Date().toISOString(), executable: result.executable || 'vlc',
    url: result.redactedUrl || null, rawUrlPresent: result.url !== null,
    headers: result.redactedHeaders, rawHeadersPresent: result.headers.length > 0,
    subtitle: result.redactedSubtitle || null, rawSubtitlePresent: result.subtitle !== null,
    quality: result.quality, resumeSeconds: result.resumeSeconds,
    windowSize: result.windowSize, sidecar: result.sidecar, argCount: result.args.length,
  };
  const tempPath = `${resultPath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(output, null, 2), { mode: 0o600 });
  await fs.rename(tempPath, resultPath);
  return resultPath;
}

async function cleanup(files) {
  for (const file of files) { try { await fs.rm(file, { force: true }); } catch {} }
}

async function main() {
  const result = parseVlcArgs(process.argv);
  result.executable = 'vlc';
  let resultPath;
  try {
    resultPath = await writeResult(result);
    if (!process.env.MOVIEBOX_CAPTURE_DIR) {
      process.stdout.write(JSON.stringify({ status: 'captured', result: resultPath }) + '\n');
    }
  } catch (err) {
    process.stderr.write(`Capture failed: ${err.message}\n`); process.exitCode = 1;
  } finally { await cleanup(result.cleanupFiles); }
}

main().catch((err) => { process.stderr.write(`Fatal: ${err.message}\n`); process.exitCode = 1; });
