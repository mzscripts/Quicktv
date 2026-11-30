'use strict';

const readline = require('node:readline');
const { runNamedCommand } = require('../services/safe-commands');

const COMMANDS = new Map([
  ['help', async () => 'Commands: help, status, uname, node, python, disk, size, exit'],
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

process.stdout.write('Authenticated terminal ready. Type help for the fixed command list.\r\n');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'runner> ', terminal: true, historySize: 0 });
rl.prompt();
rl.on('line', async (raw) => {
  const command = raw.trim().toLowerCase();
  if (command === 'exit' || command === 'quit') {
    rl.close();
    return;
  }
  const action = COMMANDS.get(command);
  const output = action ? await action() : 'Unknown command. Type help.';
  if (output) process.stdout.write(`${output}\r\n`);
  rl.prompt();
});
rl.on('close', () => process.exit(0));
