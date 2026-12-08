'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SESSION_TIMEOUT_MS, PLAYBACK_LEASE_MAX_MS, activePlaybackTimeoutDelay } = require('../src/services/terminal');

test('an active playback lease extends the old absolute timeout and expires when renewal stops', () => {
  const startedAt = 1_000;
  const oldDeadline = startedAt + SESSION_TIMEOUT_MS;
  const session = { playbackStartedAt: oldDeadline - 30_000, playbackLeaseUntil: oldDeadline + 90_000 };
  assert.equal(activePlaybackTimeoutDelay(session, oldDeadline), 90_000);
  session.playbackLeaseUntil = oldDeadline - 1;
  assert.equal(activePlaybackTimeoutDelay(session, oldDeadline), null);
});

test('playback lifetime remains resource bounded by the server maximum lease window', () => {
  const startedAt = 1_000;
  const maxDeadline = startedAt + PLAYBACK_LEASE_MAX_MS;
  const session = { playbackStartedAt: startedAt, playbackLeaseUntil: maxDeadline + 60_000 };
  assert.equal(activePlaybackTimeoutDelay(session, maxDeadline - 30_000), 30_000);
  assert.equal(activePlaybackTimeoutDelay(session, maxDeadline), null);
});
