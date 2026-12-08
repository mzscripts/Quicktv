'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MOVIEBOX_BINARY = '/usr/local/bin/moviebox-tui';

function movieboxEnvironment(baseEnv = process.env) {
  if (typeof baseEnv.HOME !== 'string' || !path.isAbsolute(baseEnv.HOME)) {
    throw new Error('A private absolute HOME is required for MovieBox-TUI.');
  }
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: baseEnv.HOME,
    TERM: baseEnv.TERM || 'xterm-256color',
    COLORTERM: baseEnv.COLORTERM || 'truecolor',
    LANG: baseEnv.LANG || 'C.UTF-8',
    MOVIEBOX_NO_IMAGE: '1',
    MOVIEBOX_LOG: 'error',
    MOVIEBOX_CONFIG_DIR: path.join(baseEnv.HOME, '.config', 'moviebox-tui')
  };
}

async function prepareConfig(configDir, downloadDir) {
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const configFile = path.join(configDir, 'config.json');
  try {
    const config = { auto_update: false, download_dir: downloadDir };
    await fs.writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

async function prepareHeadlessVlc(home) {
  const configDir = path.join(home, '.config', 'vlc');
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const configFile = path.join(configDir, 'vlcrc');
  try {
    await fs.writeFile(configFile, 'intf=dummy\nvout=dummy\naout=dummy\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

async function runMoviebox({
  spawnImpl = spawn,
  signalTarget = process,
  baseEnv = process.env,
  onStarted = () => {}
} = {}) {
  const env = movieboxEnvironment(baseEnv);
  const downloadDir = path.join(env.HOME, 'Downloads', 'MovieBox-TUI');
  await prepareConfig(env.MOVIEBOX_CONFIG_DIR, downloadDir);
  await prepareHeadlessVlc(env.HOME);
  await fs.mkdir(downloadDir, { recursive: true, mode: 0o700 });

  return new Promise((resolve) => {
    let child;
    let stopping = false;
    let settled = false;
    let forceKillTimer;
    try {
      child = spawnImpl(MOVIEBOX_BINARY, [], {
        cwd: env.HOME,
        env,
        stdio: 'inherit',
        shell: false,
        detached: false
      });
    } catch (error) {
      resolve({ error, code: null, signal: null, stopping });
      return;
    }

    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKillTimer);
      signalTarget.removeListener('SIGTERM', terminate);
      resolve(result);
    };
    child.once('spawn', onStarted);
    const terminate = () => {
      if (stopping || settled) return;
      stopping = true;
      try { child.kill('SIGTERM'); } catch {}
      forceKillTimer = setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 1500);
      forceKillTimer.unref();
    };

    child.once('error', (error) => cleanup({ error, code: null, signal: null, stopping }));
    child.once('exit', (code, signal) => cleanup({ code, signal, error: null, stopping }));
    signalTarget.once('SIGTERM', terminate);
  });
}

module.exports = { MOVIEBOX_BINARY, movieboxEnvironment, prepareConfig, prepareHeadlessVlc, runMoviebox };
