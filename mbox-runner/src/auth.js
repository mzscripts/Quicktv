'use strict';

const crypto = require('node:crypto');

function isAuthorized(request) {
  const expected = process.env.RUNNER_TEST_TOKEN;
  const header = request.headers.authorization;
  if (typeof expected !== 'string' || expected.length === 0 || typeof header !== 'string') return false;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const secret = Buffer.from(expected);
  return supplied.length === secret.length && crypto.timingSafeEqual(supplied, secret);
}

module.exports = { isAuthorized };
