'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { VlcProcessMonitor, splitCmdline, parseProcStat, extractStreamUrl, extractLocalSidecarUrl, isPublicHttpUrl, resolvesToPublicAddress } = require('../src/terminal/vlc-process-monitor');

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function procStat(pid, ppid, startTime) {
  const fields = Array(20).fill('0');
  fields[0] = 'S'; fields[1] = String(ppid); fields[19] = String(startTime);
  return `${pid} (process name with ) char) ${fields.join(' ')}`;
}

async function writeProc(root, pid, ppid, startTime, executable, argv) {
  const dir = path.join(root, String(pid));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'stat'), procStat(pid, ppid, startTime));
  await fs.writeFile(path.join(dir, 'cmdline'), Buffer.from(`${argv.join('\0')}\0`));
  await fs.symlink(executable, path.join(dir, 'exe'));
}

test('parses proc stat and null-separated cmdline including spaces and parentheses', () => {
  assert.deepEqual(parseProcStat(procStat(22, 10, 9876)), { ppid: 10, startTime: '9876' });
  assert.deepEqual(splitCmdline(Buffer.from('/usr/bin/vlc\0--file-caching=1000\0https://cdn.example/a.mp4?x=a%2Fb&sig=s%3D1\0')), [
    '/usr/bin/vlc', '--file-caching=1000', 'https://cdn.example/a.mp4?x=a%2Fb&sig=s%3D1'
  ]);
});

test('extracts direct, HLS and DASH URLs exactly and ignores option values, files and private hosts', () => {
  const mp4 = 'https://media.example/movie.mp4?token=a%2Fb&sig=x%3Dy#part';
  const hls = 'https://media.example/live.m3u8?Policy=p&Signature=s';
  const dash = 'https://media.example/manifest.mpd?X-Amz-Signature=a%2Fb';
  assert.equal(extractStreamUrl(['/usr/bin/vlc', '--http-referrer=https://catalog.example/watch', mp4]), mp4);
  assert.equal(extractStreamUrl(['/usr/bin/vlc', '--http-referrer', 'https://catalog.example/watch', '--sub-file=/tmp/sub.srt', hls]), hls);
  assert.equal(extractStreamUrl(['/usr/bin/vlc', '/tmp/subtitle.srt', dash]), dash);
  assert.equal(extractStreamUrl(['/usr/bin/vlc', '/tmp/movie.mp4', '/tmp/subtitle.srt']), null);
  for (const url of ['http://localhost/a.m3u8', 'http://127.0.0.1:9000/a.mpd', 'http://192.168.1.2/stream', 'http://[::1]/a', 'http://10.0.0.3/a', 'file:///tmp/video.mp4']) {
    assert.equal(isPublicHttpUrl(url), false, url);
    assert.equal(extractStreamUrl(['/usr/bin/vlc', url]), null, url);
  }
});

test('hostname validation rejects private DNS answers and accepts public addresses', async () => {
  assert.equal(await resolvesToPublicAddress('https://cdn.example/video.mp4', publicLookup), true);
  assert.equal(await resolvesToPublicAddress('https://cdn.example/video.mp4', async () => [
    { address: '93.184.216.34', family: 4 }, { address: '10.2.3.4', family: 4 }
  ]), false);
  assert.equal(await resolvesToPublicAddress('https://cdn.example/video.mp4', async () => { throw new Error('DNS unavailable'); }), false);
});

test('only VLC processes descending from the session PTY are emitted, once per PID start time', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 100, 1, 1000, '/usr/bin/node', ['/usr/bin/node', 'console.js']);
  await writeProc(root, 101, 100, 1001, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  await writeProc(root, 102, 101, 1002, '/usr/bin/vlc', ['/usr/bin/vlc', '--no-one-instance', 'https://cdn.example/one.mp4?token=secret']);
  await writeProc(root, 200, 1, 2000, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://cdn.example/unrelated.mp4']);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const session = { finished: false };
  const events = [];
  const record = await monitor.start({ session, rootPid: 100, emit: (event) => events.push(event) });
  assert.equal(events.length, 1);
  assert.equal(events[0].url, 'https://cdn.example/one.mp4?token=secret');
  assert.equal(events[0].format, 'mp4');
  await monitor.scan(record);
  assert.equal(events.length, 1, 'the same pid and start time is deduplicated');

  await fs.rm(path.join(root, '102'), { recursive: true });
  await writeProc(root, 102, 101, 1003, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://cdn.example/two.m3u8?sig=two']);
  await monitor.scan(record);
  assert.equal(events.length, 2, 'PID reuse with a new start time is detected');
  assert.equal(events[1].format, 'hls');
  monitor.stopSession(session);
  assert.equal(record.stopped, true);
  assert.equal(monitor.sessions.size, 0);
});

test('disappearing or inaccessible proc entries do not stop monitoring', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-race-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 300, 1, 3000, '/usr/bin/node', ['/usr/bin/node']);
  await writeProc(root, 301, 300, 3001, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  await writeProc(root, 302, 301, 3002, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://cdn.example/race.mp4']);
  const readFile = async (filename, encoding) => {
    if (filename.endsWith('/302/stat')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    return fs.readFile(filename, encoding);
  };
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, readFile, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const record = await monitor.start({ session: { finished: false }, rootPid: 300, emit() {} });
  await monitor.scan(record);
  assert.equal(record.stopped, false);
  await fs.rm(path.join(root, '302'), { recursive: true });
  await monitor.scan(record);
  assert.equal(record.stopped, false);
});

test('two PTY roots receive only VLC descendants from their own process tree', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-sessions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 500, 1, 5000, '/usr/bin/node', ['/usr/bin/node', 'session-a']);
  await writeProc(root, 501, 1, 5001, '/usr/bin/node', ['/usr/bin/node', 'session-b']);
  await writeProc(root, 502, 500, 5002, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  await writeProc(root, 503, 501, 5003, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  await writeProc(root, 504, 502, 5004, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://a.example/a.mp4']);
  await writeProc(root, 505, 503, 5005, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://b.example/b.mp4']);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const sessionA = { finished: false }; const sessionB = { finished: false };
  const eventsA = []; const eventsB = [];
  await monitor.start({ session: sessionA, rootPid: 500, emit: (event) => eventsA.push(event) });
  await monitor.start({ session: sessionB, rootPid: 501, emit: (event) => eventsB.push(event) });
  assert.deepEqual(eventsA.map((event) => event.url), ['https://a.example/a.mp4']);
  assert.deepEqual(eventsB.map((event) => event.url), ['https://b.example/b.mp4']);
});

test('localhost sidecar URLs are handed to the runner relay and not exposed directly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-sidecar-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 400, 1, 4000, '/usr/bin/node', ['/usr/bin/node']);
  await writeProc(root, 401, 400, 4001, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  const sidecarUrl = 'http://127.0.0.1:43321/https/cdn.example/dash/manifest.mpd?token=private';
  await writeProc(root, 402, 401, 4002, '/usr/bin/vlc', ['/usr/bin/vlc', sidecarUrl]);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const events = [];
  await monitor.start({ session: { finished: false }, rootPid: 400, emit: (event) => events.push(event) });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'playback_candidate');
  assert.equal(events[0].sidecar_url, sidecarUrl);
  assert.equal(extractLocalSidecarUrl(['/usr/bin/vlc', sidecarUrl]), sidecarUrl);
  assert.equal(events[0].url, undefined);
});

test('monitor shutdown clears every active session timer and tracking record', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-shutdown-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 700, 1, 7000, '/usr/bin/node', ['/usr/bin/node']);
  const monitor = new VlcProcessMonitor({ procRoot: root, lookup: publicLookup, intervalMs: 60_000, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  const record = await monitor.start({ session: { finished: false }, rootPid: 700, emit() {} });
  monitor.shutdown();
  assert.equal(monitor.closed, true);
  assert.equal(record.stopped, true);
  assert.equal(monitor.sessions.size, 0);
});

test('Rosetta MovieBox detected via argv exact match when exe is rosetta', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-rosetta-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 100, 1, 1000, '/usr/bin/node', ['/usr/bin/node']);
  await writeProc(root, 101, 100, 1001, '/run/rosetta/rosetta', ['/usr/local/bin/moviebox-tui']);
  await writeProc(root, 102, 101, 1002, '/usr/bin/vlc', ['/usr/bin/vlc', 'https://cdn.example/race.mp4']);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const session = { finished: false };
  const events = [];
  const record = await monitor.start({ session, rootPid: 100, emit: (event) => events.push(event) });
  assert.equal(events.length, 1, 'Rosetta MovieBox is detected via argv');
  assert.equal(events[0].url, 'https://cdn.example/race.mp4');
  await monitor.scan(record);
  assert.equal(events.length, 1, 'deduplicated');
  monitor.stopSession(session);
});

// False-positive argv entries should not trigger MovieBox detection
test('Rosetta MovieBox not detected when argv has loose substring', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-fp-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 100, 1, 1000, '/usr/bin/node', ['/usr/bin/node']);
  await writeProc(root, 201, 100, 2001, '/usr/bin/node', ['/usr/local/bin/moviebox-tui-extra']);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const session = { finished: false };
  const events = [];
  const record = await monitor.start({ session, rootPid: 100, emit: (event) => events.push(event) });
  assert.equal(events.length, 0, 'loose substring in argv is not a false positive for MovieBox');
  monitor.stopSession(session);
});

// Native MovieBox detection preserved via exe path
test('Native MovieBox detection preserved when exe path is /usr/local/bin/moviebox-tui', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-native-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await writeProc(root, 301, 1, 3001, '/usr/local/bin/moviebox-tui', ['/usr/local/bin/moviebox-tui']);
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  const { isMovieboxProcess } = require('../src/terminal/vlc-process-monitor');
  const info = await monitor.processInfo(301);
  assert.ok(isMovieboxProcess(info), 'native MovieBox detected via exe');
  monitor.stopSession({ finished: false });
});

// isMovieboxProcess combines exe and argv detection
test('isMovieboxProcess combines exe and argv detection correctly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mbox-proc-combined-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const monitor = new VlcProcessMonitor({ procRoot: root, intervalMs: 60_000, lookup: publicLookup, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {} });
  t.after(() => monitor.shutdown());
  // Native: exe matches /usr/local/bin/moviebox-tui
  await writeProc(root, 401, 1, 4001, '/usr/local/bin/moviebox-tui', ['/usr/bin/node']);
  // Rosetta: exe is rosetta but argv has exact match
  await writeProc(root, 402, 1, 4002, '/run/rosetta/rosetta', ['/usr/local/bin/moviebox-tui']);
  // Neither
  await writeProc(root, 403, 1, 4003, '/usr/bin/vlc', ['/usr/bin/vlc']);
  // argv has exact match but exe is different (Rosetta case)
  await writeProc(root, 404, 1, 4004, '/usr/local/bin/moviebox-tui-extra', ['/usr/local/bin/moviebox-tui']);
  const { isMovieboxProcess } = require('../src/terminal/vlc-process-monitor');
  const info1 = { exe: '/usr/local/bin/moviebox-tui', argv: ['/usr/bin/node'] };
  const info2 = { exe: '/run/rosetta/rosetta', argv: ['/usr/local/bin/moviebox-tui'] };
  const info3 = { exe: '/usr/bin/vlc', argv: ['/usr/bin/vlc'] };
  const info4 = { exe: '/usr/local/bin/moviebox-tui-extra', argv: ['/usr/local/bin/moviebox-tui'] };
  const info5 = { exe: '/usr/local/bin/moviebox-tui-extra', argv: ['/usr/bin/node'] };
  assert.equal(isMovieboxProcess(info1), true, 'native exe detection');
  assert.equal(isMovieboxProcess(info2), true, 'Rosetta argv detection');
  assert.equal(isMovieboxProcess(info3), false, 'no MovieBox');
  assert.equal(isMovieboxProcess(info4), true, 'Rosetta argv with different exe basename');
  assert.equal(isMovieboxProcess(info5), false, 'neither exe nor argv exact match');
  monitor.stopSession({ finished: false });
});
