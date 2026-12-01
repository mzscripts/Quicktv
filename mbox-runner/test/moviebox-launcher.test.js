'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { MOVIEBOX_BINARY, runMoviebox } = require('../src/terminal/moviebox-launcher');

async function makeHome() {
  return fs.mkdtemp(path.join(__dirname, '.tmp-moviebox-home-'));
}

test('launcher uses the pinned executable, no arguments, isolated config and no inherited secrets', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.kill = () => true;
  let invocation;
  const resultPromise = runMoviebox({
    baseEnv: { HOME: home, TERM: 'xterm-256color', RUNNER_TEST_TOKEN: 'must-not-leak' },
    signalTarget: new EventEmitter(),
    spawnImpl: (...args) => { invocation = args; return child; }
  });

  while (!invocation) await new Promise((resolve) => setImmediate(resolve));
  const [executable, args, options] = invocation;
  assert.equal(executable, MOVIEBOX_BINARY);
  assert.deepEqual(args, []);
  assert.equal(options.shell, false);
  assert.equal(options.detached, false);
  assert.equal(options.stdio, 'inherit');
  assert.equal(options.env.HOME, home);
  assert.equal(options.env.TERM, 'xterm-256color');
  assert.equal(options.env.MOVIEBOX_NO_IMAGE, '1');
  assert.equal(options.env.RUNNER_TEST_TOKEN, undefined);
  assert.equal(options.env.MOVIEBOX_CONFIG_DIR, path.join(home, '.config', 'moviebox-tui'));
  const config = JSON.parse(await fs.readFile(path.join(options.env.MOVIEBOX_CONFIG_DIR, 'config.json'), 'utf8'));
  assert.equal(config.auto_update, false);
  assert.equal(await fs.readFile(path.join(home, '.config', 'vlc', 'vlcrc'), 'utf8'), 'intf=dummy\nvout=dummy\naout=dummy\n');

  child.emit('exit', 0, null);
  assert.deepEqual(await resultPromise, { code: 0, signal: null, error: null, stopping: false });
});

test('SIGTERM is forwarded to the MovieBox child and resolves the launcher after exit', async (t) => {
  const home = await makeHome();
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const signals = new EventEmitter();
  const child = new EventEmitter();
  const killedWith = [];
  child.kill = (signal) => {
    killedWith.push(signal);
    if (signal === 'SIGTERM') setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    return true;
  };
  const resultPromise = runMoviebox({ baseEnv: { HOME: home }, signalTarget: signals, spawnImpl: () => child });
  while (child.listenerCount('exit') === 0) await new Promise((resolve) => setImmediate(resolve));
  signals.emit('SIGTERM');
  assert.deepEqual(await resultPromise, { code: null, signal: 'SIGTERM', error: null, stopping: true });
  assert.deepEqual(killedWith, ['SIGTERM']);
  assert.equal(signals.listenerCount('SIGTERM'), 0);
});
