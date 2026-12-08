'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { movieboxEnvironment } = require('../src/terminal/moviebox-launcher');

test('MovieBox launcher does not install or prioritize a VLC interception shim', () => {
  const env = movieboxEnvironment({ HOME: '/tmp/mbox-session', RUNNER_TEST_TOKEN: 'not-inherited' });
  assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(env.MOVIEBOX_CAPTURE_DIR, undefined);
  assert.equal(env.RUNNER_TEST_TOKEN, undefined);
});
