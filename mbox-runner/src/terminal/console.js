'use strict';

const readline = require('node:readline');
const { runNamedCommand } = require('../services/safe-commands');
const { runMoviebox } = require('./moviebox-launcher');

const COMMANDS = new Map([
  ['help', async () => 'Commands: help, status, uname, node, python, disk, size, moviebox, exit'],
  ['status', async () => `Runtime ${process.version} on ${process.platform}/${process.arch}`],
  ['uname', async () => show('uname -a')],
  ['node', async () => show('node --version')],
  ['python', async () => show('python3 --version')],
  ['disk', async () => show('df -h')],
  ['size', async () => `${process.stdout.columns || 80}x${process.stdout.rows || 24}`]
]);

async function show(name) {
  const result = await runNamedCommand(name);
  return result ? `${result.stdout}${result.stderr}`.trimEnd() : 'Diagnostic unavailable';
}

let rl;
let busy = false;
let launchingMoviebox = false;
let quitting = false;

process.stdout.write('Authenticated terminal ready. Type help for the fixed command list.\r\n');

function startPrompt() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'runner> ', terminal: true, historySize: 0 });
  rl.prompt();
  rl.on('line', async (raw) => {
    if (busy) return;
    busy = true;
    const command = raw.trim().toLowerCase();
    if (command === 'exit' || command === 'quit') {
      quitting = true;
      rl.close();
      process.exit(0);
      return;
    }
    if (command === 'moviebox') {
      launchingMoviebox = true;
      rl.close();
      process.stdout.write('\r\nLaunching MovieBox-TUI. Quit it with q or Ctrl-C to return here.\r\n');
      let result;
      try { result = await runMoviebox(); }
      catch (error) { result = { error, stopping: false, code: null, signal: null }; }
      if (result.stopping) {
        process.exit(143);
        return;
      }
      if (result.error) {
        process.stdout.write(`\r\nMovieBox-TUI could not start: ${result.error.code || 'launch error'}.\r\n`);
      } else {
        process.stdout.write(`\r\nMovieBox-TUI exited${result.signal ? ` (${result.signal})` : ` (code ${result.code})`}.\r\n`);
      }
      launchingMoviebox = false;
      busy = false;
      process.stdin.resume();
      startPrompt();
      return;
    }
    const action = COMMANDS.get(command);
    const output = action ? await action() : 'Unknown command. Type help.';
    if (output) process.stdout.write(`${output}\r\n`);
    busy = false;
    rl.prompt();
  });
  rl.on('close', () => {
    if (!launchingMoviebox && !quitting) process.exit(0);
  });
}

startPrompt();
