'use strict';

const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DownloadManager } = require('../src/services/downloads');

class CaptureResponse extends Writable {
  constructor() {
    super();
    this.chunks = [];
    this.headers = {};
  }

  _write(chunk, encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  writeHead(statusCode, headers) {
    this.statusCode = statusCode;
    this.headers = headers;
  }

  get body() {
    return Buffer.concat(this.chunks);
  }
}

function request(method, headers = {}) {
  return { method, headers };
}

test('download access is session-scoped and completed files stream with ranges', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-download-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const token = 'session-download-token-that-is-long-enough';
  const manager = new DownloadManager(directory, token);
  t.after(() => manager.close());
  const filename = path.join(directory, 'film.mp4');
  await fs.writeFile(filename, 'abcdef');

  const denied = new CaptureResponse();
  await manager.handle(request('GET'), denied, '/api/downloads');
  assert.equal(denied.statusCode, 401);

  const access = new CaptureResponse();
  await manager.handle(request('POST', { authorization: `Bearer ${token}` }), access, '/api/downloads/access');
  assert.equal(access.statusCode, 204);
  assert.match(access.headers['set-cookie'], /HttpOnly; SameSite=Strict/);
  const cookie = access.headers['set-cookie'].split(';', 1)[0];

  const listingResponse = new CaptureResponse();
  await manager.handle(request('GET', { cookie }), listingResponse, '/api/downloads');
  const listing = JSON.parse(listingResponse.body.toString('utf8'));
  const file = listing.files.find((entry) => entry.name === 'film.mp4');
  assert.equal(listing.ephemeral, true);
  assert.ok(file?.complete);

  const ranged = new CaptureResponse();
  await manager.handle(request('GET', { cookie, range: 'bytes=1-3' }), ranged, `/api/downloads/files/${file.id}`);
  assert.equal(ranged.statusCode, 206);
  assert.equal(ranged.headers['content-range'], 'bytes 1-3/6');
  assert.equal(ranged.body.toString(), 'bcd');

  const invalidRange = new CaptureResponse();
  await manager.handle(request('GET', { cookie, range: 'bytes=99-' }), invalidRange, `/api/downloads/files/${file.id}`);
  assert.equal(invalidRange.statusCode, 416);

  const traversal = new CaptureResponse();
  await manager.handle(request('GET', { cookie }), traversal, '/api/downloads/files/../../etc/passwd');
  assert.equal(traversal.statusCode, 404);
});

test('partial downloads report progress and can only be discarded after they stop changing', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'runner-download-partial-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const manager = new DownloadManager(directory, 'another-long-download-session-token');
  t.after(() => manager.close());

  await fs.writeFile(path.join(directory, 'film.mp4.part'), Buffer.alloc(42));
  await fs.writeFile(path.join(directory, 'film.mp4.part.json'), JSON.stringify({
    total: 100,
    segment_progress: [20, 22]
  }));
  const listing = await manager.listFiles();
  assert.deepEqual(listing.files.map(({ name, complete, downloadedBytes, totalBytes }) => ({
    name, complete, downloadedBytes, totalBytes
  })), [{
    name: 'film.mp4',
    complete: false,
    downloadedBytes: 42,
    totalBytes: 100
  }]);

  const activeDelete = new CaptureResponse();
  await manager.handle(request('DELETE', { authorization: 'Bearer another-long-download-session-token' }), activeDelete, `/api/downloads/files/${listing.files[0].id}`);
  assert.equal(activeDelete.statusCode, 409);

  const old = new Date(Date.now() - 60_000);
  await fs.utimes(path.join(directory, 'film.mp4.part'), old, old);
  await fs.utimes(path.join(directory, 'film.mp4.part.json'), old, old);
  const staleListing = await manager.listFiles();
  assert.equal(staleListing.files[0].active, false);
  const deleted = new CaptureResponse();
  await manager.handle(request('DELETE', { authorization: 'Bearer another-long-download-session-token' }), deleted, `/api/downloads/files/${staleListing.files[0].id}`);
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(JSON.parse(deleted.body.toString()), { deleted: true });
  await assert.rejects(fs.stat(path.join(directory, 'film.mp4.part')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(directory, 'film.mp4.part.json')), { code: 'ENOENT' });
});
