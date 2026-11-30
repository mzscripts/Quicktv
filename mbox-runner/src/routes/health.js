'use strict';

function health() {
  return {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    runtime: process.version,
    platform: process.platform
  };
}

module.exports = { health };
