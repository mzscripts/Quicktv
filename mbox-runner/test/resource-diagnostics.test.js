'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  collectProcessSnapshot,
  parseProcStat,
  parseResidentBytes,
  scanDownloadDirectory
} = require('../src/services/resource-diagnostics');

function procStat(pid, ppid, startTime) {
  const fields = Array(20).fill('0');
  fields[0] = 'S';
  fields[1] = String(ppid);
  fields[19] = String(startTime);
  return `${pid} (moviebox process) ${fields.join(' ')}`;
}

async function writeProcess(procRoot, pid, ppid, startTime, executable, rssKb) {
  const directory = path.join(procRoot, String(pid));
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'stat'), procStat(pid, ppid, startTime));
  await fs.writeFile(path.join(directory, 'status'), `Name:\ttest\nVmRSS:\t${rssKb} kB\n`);
  await fs.symlink(executable, path.join(directory, 'exe'));
}

test('process snapshots report roles, RSS and cgroup usage without command lines', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-resource-test-'));
  const procRoot = path.join(root, 'proc');
  const cgroupRoot = path.join(root, 'cgroup');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(procRoot);
  await fs.mkdir(cgroupRoot);
  await writeProcess(procRoot, 100, 1, 1000, '/usr/bin/node', 40_000);
  await writeProcess(procRoot, 101, 100, 1001, '/usr/local/bin/moviebox-tui', 80_000);
  await writeProcess(procRoot, 102, 101, 1002, '/usr/bin/vlc', 120_000);
  await writeProcess(procRoot, 200, 1, 2000, '/usr/bin/other', 900_000);
  await fs.writeFile(path.join(cgroupRoot, 'cgroup.procs'), '100\n101\n102\n');
  await fs.writeFile(path.join(cgroupRoot, 'memory.current'), String(400 * 1024 * 1024));
  await fs.writeFile(path.join(cgroupRoot, 'memory.max'), String(512 * 1024 * 1024));

  const snapshot = await collectProcessSnapshot({ procRoot, cgroupRoot, runnerPid: 100 });
  assert.equal(snapshot.cgroupMemory.currentBytes, 400 * 1024 * 1024);
  assert.equal(snapshot.cgroupMemory.limitBytes, 512 * 1024 * 1024);
  assert.equal(snapshot.cgroupMemory.usagePercent, 78.1);
  assert.deepEqual(snapshot.roleCounts, { 'runner-node': 1, moviebox: 1, vlc: 1 });
  assert.deepEqual(snapshot.processes.map(({ role }) => role), ['vlc', 'moviebox', 'runner-node']);
  assert.equal(snapshot.processes[0].residentBytes, 120_000 * 1024);
  assert.doesNotMatch(JSON.stringify(snapshot), /token|moviebox process/);
});

test('process memory parsers handle Linux status and stat formats', () => {
  assert.deepEqual(parseProcStat(procStat(22, 10, 9876)), { ppid: 10, startTime: '9876' });
  assert.equal(parseResidentBytes('Name:\tnode\nVmRSS:\t2048 kB\n'), 2 * 1024 * 1024);
  assert.equal(parseResidentBytes('Name:\tnode\n'), null);
});

test('download directory metrics distinguish completed files from temporary parts', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-download-metrics-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Movies', 'Title'), { recursive: true });
  await fs.writeFile(path.join(root, 'Movies', 'Title', 'movie.mp4'), Buffer.alloc(1024));
  await fs.writeFile(path.join(root, 'Movies', 'Title', 'unfinished.mp4.part'), Buffer.alloc(512));
  await fs.writeFile(path.join(root, 'Movies', 'Title', 'unfinished.mp4.part.json'), '{"total":999}');

  const stats = await scanDownloadDirectory(root);
  assert.equal(stats.completeFiles, 1);
  assert.equal(stats.partialFiles, 1);
  assert.equal(stats.logicalBytes, 1536);
  assert.ok(stats.allocatedBytes > 0);
  assert.equal(typeof stats.freeBytes, 'number');
});
