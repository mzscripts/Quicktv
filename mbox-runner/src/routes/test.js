'use strict';

const { runDiagnostics } = require('../services/safe-commands');

async function diagnostics() {
  return { results: await runDiagnostics() };
}

module.exports = { diagnostics };
