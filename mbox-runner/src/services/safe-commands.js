'use strict';

const { spawn } = require('node:child_process');

const COMMANDS = Object.freeze([
  { name: 'uname -a', file: 'uname', args: ['-a'] },
  { name: 'node --version', file: 'node', args: ['--version'] },
  { name: 'python3 --version', file: 'python3', args: ['--version'] },
  { name: 'id', file: 'id', args: [] },
  { name: 'df -h', file: 'df', args: ['-h'] }
]);

const TIMEOUT_MS = 5000;
const OUTPUT_LIMIT = 16 * 1024;

function runOne(command) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputLimited = false;
    let settled = false;
    const child = spawn(command.file, command.args, {
      shell: false,
      env: { PATH: process.env.PATH || '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    timer.unref();

    function append(stream, chunk, target) {
      const remaining = OUTPUT_LIMIT - Buffer.byteLength(target);
      if (remaining <= 0) {
        outputLimited = true;
        child.kill('SIGKILL');
        return target;
      }
      const bytes = chunk.subarray(0, remaining);
      const next = target + bytes.toString('utf8');
      if (bytes.length < chunk.length) {
        outputLimited = true;
        child.kill('SIGKILL');
      }
      return next;
    }
    child.stdout.on('data', (chunk) => { stdout = append('stdout', chunk, stdout); });
    child.stderr.on('data', (chunk) => { stderr = append('stderr', chunk, stderr); });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ command: command.name, stdout, stderr: error.code === 'ENOENT' ? 'Executable unavailable' : 'Process could not start', exitCode: null, timedOut, outputLimited });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ command: command.name, stdout, stderr, exitCode: code, timedOut, outputLimited });
    });
  });
}

async function runDiagnostics() {
  const results = [];
  for (const command of COMMANDS) results.push(await runOne(command));
  return results;
}

async function runNamedCommand(name) {
  const command = COMMANDS.find((entry) => entry.name === name);
  if (!command) throw new Error('Command is not allowlisted');
  return runOne(command);
}

module.exports = { runDiagnostics, runNamedCommand, runOne, COMMANDS };
