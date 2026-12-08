'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const PROCESS_READ_BATCH_SIZE = 24;
const MAX_REPORTED_PROCESSES = 32;
const MAX_DOWNLOAD_SCAN_ENTRIES = 512;
const MAX_DOWNLOAD_SCAN_DEPTH = 5;

function parseProcStat(text) {
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  if (fields.length < 20) return null;
  const ppid = Number(fields[1]);
  const startTime = fields[19];
  if (!Number.isInteger(ppid) || !/^\d+$/.test(startTime)) return null;
  return { ppid, startTime };
}

function parseResidentBytes(status) {
  const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
  return match ? Number(match[1]) * 1024 : null;
}

function processRole(pid, runnerPid, executable) {
  if (pid === runnerPid) return 'runner-node';
  const name = path.basename(executable || '').replace(/ \(deleted\)$/, '').toLowerCase();
  if (name === 'moviebox-tui') return 'moviebox';
  if (['vlc', 'vlc.real', 'vlc-bin', 'vlc-wrapper'].includes(name)) return 'vlc';
  if (name === 'ffmpeg' || name === 'ffmpeg.exe') return 'ffmpeg';
  if (name === 'yt-dlp' || name === 'yt-dlp.exe') return 'yt-dlp';
  if (name === 'node' || name === 'nodejs') return 'terminal-node';
  return 'other';
}

async function readOptional(filename, encoding, readFile) {
  try {
    return await readFile(filename, encoding);
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM', 'EIO'].includes(error.code)) return null;
    throw error;
  }
}

async function readProcess(procRoot, pid, runnerPid, readFile, readlink) {
  const processPath = path.join(procRoot, String(pid));
  const [stat, status, executable] = await Promise.all([
    readOptional(path.join(processPath, 'stat'), 'utf8', readFile),
    readOptional(path.join(processPath, 'status'), 'utf8', readFile),
    readOptional(path.join(processPath, 'exe'), undefined, readlink)
  ]);
  if (!stat || !status) return null;
  const identity = parseProcStat(stat);
  const residentBytes = parseResidentBytes(status);
  if (!identity || residentBytes === null) return null;
  return {
    pid,
    ppid: identity.ppid,
    startTime: identity.startTime,
    residentBytes,
    role: processRole(pid, runnerPid, executable)
  };
}

async function readCgroupMemory(cgroupRoot, readFile) {
  const candidates = [
    ['memory.current', 'memory.max'],
    ['memory/memory.usage_in_bytes', 'memory/memory.limit_in_bytes']
  ];
  for (const [usageName, limitName] of candidates) {
    const [usageText, limitText] = await Promise.all([
      readOptional(path.join(cgroupRoot, usageName), 'utf8', readFile),
      readOptional(path.join(cgroupRoot, limitName), 'utf8', readFile)
    ]);
    if (usageText === null || limitText === null) continue;
    const currentBytes = Number.parseInt(usageText, 10);
    const parsedLimit = Number.parseInt(limitText, 10);
    const limitBytes = limitText.trim() === 'max' || !Number.isSafeInteger(parsedLimit) ? null : parsedLimit;
    return {
      currentBytes: Number.isSafeInteger(currentBytes) ? currentBytes : null,
      limitBytes: limitBytes && limitBytes > 0 ? limitBytes : null
    };
  }
  return { currentBytes: null, limitBytes: null };
}

async function processIdsInCgroup(cgroupRoot, readFile) {
  const value = await readOptional(path.join(cgroupRoot, 'cgroup.procs'), 'utf8', readFile);
  if (value === null) return null;
  return new Set(value.split(/\s+/).filter((entry) => /^\d+$/.test(entry)).map(Number));
}

function descendantsOf(processes, rootPid) {
  const ids = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of processes) {
      if (!ids.has(item.pid) && ids.has(item.ppid)) {
        ids.add(item.pid);
        changed = true;
      }
    }
  }
  return ids;
}

async function collectProcessSnapshot({
  procRoot = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
  runnerPid = process.pid,
  readFile = fs.readFile,
  readlink = fs.readlink,
  readdir = fs.readdir
} = {}) {
  const names = await readdir(procRoot);
  const pids = names.filter((name) => /^\d+$/.test(name)).map(Number);
  const processes = [];
  for (let offset = 0; offset < pids.length; offset += PROCESS_READ_BATCH_SIZE) {
    const batch = pids.slice(offset, offset + PROCESS_READ_BATCH_SIZE);
    const results = await Promise.all(batch.map((pid) => readProcess(procRoot, pid, runnerPid, readFile, readlink)));
    processes.push(...results.filter(Boolean));
  }

  const cgroupIds = await processIdsInCgroup(cgroupRoot, readFile);
  const includedIds = cgroupIds || descendantsOf(processes, runnerPid);
  const included = processes.filter((item) => includedIds.has(item.pid));
  const roleCounts = {};
  for (const item of included) roleCounts[item.role] = (roleCounts[item.role] || 0) + 1;
  const topProcesses = included
    .sort((left, right) => right.residentBytes - left.residentBytes)
    .slice(0, MAX_REPORTED_PROCESSES)
    .map(({ pid, ppid, role, residentBytes }) => ({ pid, ppid, role, residentBytes }));
  const cgroupMemory = await readCgroupMemory(cgroupRoot, readFile);
  return {
    cgroupMemory: {
      ...cgroupMemory,
      usagePercent: cgroupMemory.currentBytes !== null && cgroupMemory.limitBytes
        ? Number(((cgroupMemory.currentBytes / cgroupMemory.limitBytes) * 100).toFixed(1))
        : null
    },
    processCount: included.length,
    omittedProcessCount: Math.max(0, included.length - topProcesses.length),
    roleCounts,
    processes: topProcesses
  };
}

async function scanDownloadDirectory(directory) {
  const result = {
    completeFiles: 0,
    partialFiles: 0,
    logicalBytes: 0,
    allocatedBytes: 0,
    activePartialFiles: 0,
    freeBytes: null,
    scanTruncated: false
  };
  try {
    const filesystem = await fs.statfs(directory);
    result.freeBytes = Number(filesystem.bavail) * Number(filesystem.bsize);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  const pending = [{ directory, depth: 0 }];
  let entriesRead = 0;
  const activeSince = Date.now() - 30_000;

  while (pending.length) {
    const current = pending.pop();
    let entries;
    try { entries = await fs.readdir(current.directory, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
    for (const entry of entries) {
      entriesRead += 1;
      if (entriesRead > MAX_DOWNLOAD_SCAN_ENTRIES) {
        result.scanTruncated = true;
        return result;
      }
      const filename = path.join(current.directory, entry.name);
      if (entry.isDirectory() && current.depth < MAX_DOWNLOAD_SCAN_DEPTH) {
        pending.push({ directory: filename, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile() || entry.name.endsWith('.part.json')) continue;
      let stat;
      try { stat = await fs.stat(filename); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      const allocated = Number.isFinite(stat.blocks) ? stat.blocks * 512 : stat.size;
      result.allocatedBytes += allocated;
      if (entry.name.endsWith('.part')) {
        result.partialFiles += 1;
        result.logicalBytes += stat.size;
        if (stat.mtimeMs >= activeSince) result.activePartialFiles += 1;
      } else {
        result.completeFiles += 1;
        result.logicalBytes += stat.size;
      }
    }
  }
  return result;
}

module.exports = {
  collectProcessSnapshot,
  parseProcStat,
  parseResidentBytes,
  processRole,
  readCgroupMemory,
  scanDownloadDirectory
};
