#!/usr/bin/env node
'use strict';

const fs = require('fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { runMoviebox } = require('../src/terminal/moviebox-launcher');

async function main() {
  const home = await fs.mkdtemp(path.join(__dirname, '.tmp-mb-home-'));
  const child = new EventEmitter();
  let invocation;
  const resultPromise = runMoviebox({
    baseEnv: {
      HOME: home,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: 'C.UTF-8',
      MOVIEBOX_NO_IMAGE: '1',
      MOVIEBOX_LOG: 'error',
      MOVIEBOX_CONFIG_DIR: path.join(home, '.config', 'moviebox-tui')
    },
    signalTarget: new EventEmitter(),
    spawnImpl: (...args) => { invocation = args; return child; }
  });
  while (!invocation) await new Promise((resolve) => setImmediate(resolve));
  const [executable, args, options] = invocation;
  console.log('Executable:', executable);
  console.log('Args   :', args); // always []
  console.log('Options.env:');
  for (const [k, v] of Object.entries(options.env)) console.log(`  ${k}=${v}`);
  child.emit('exit', null, 'OK');
}

main().catch(e=>{console.error(e);process.exit(1)});
