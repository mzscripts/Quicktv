'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const MAX_DOWNLOAD_LIST_ENTRIES = 512;
const MAX_DOWNLOAD_DIRECTORY_DEPTH = 5;
const MAX_CONCURRENT_BROWSER_DOWNLOADS = 2;
const DOWNLOAD_STREAM_HIGH_WATER_MARK = 64 * 1024;
const ACTIVE_PARTIAL_AGE_MS = 30_000;

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  response.end(body);
}

function parseCookies(header) {
  const result = new Map();
  for (const part of (header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    result.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  return result;
}

function contentDisposition(filename) {
  const fallback = path.basename(filename).replace(/[^\x20-\x7e]|["\\;]/g, '_') || 'download';
  const encoded = encodeURIComponent(path.basename(filename)).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size <= 0) return false;
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return false;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function byteLength(stats) {
  return Number.isFinite(stats.blocks) ? stats.blocks * 512 : stats.size;
}

class DownloadManager {
  constructor(directory, token, { storageLimitBytes = null, onActivity = () => {} } = {}) {
    this.directory = path.resolve(directory);
    this.storageLimitBytes = storageLimitBytes;
    this.onActivity = onActivity;
    this.tokenDigest = crypto.createHash('sha256').update(token).digest();
    this.fileIdKey = Buffer.from(token);
    this.activeResponses = new Set();
    this.closed = false;
  }

  authorized(token) {
    if (typeof token !== 'string' || token.length < 32 || token.length > 128) return false;
    const provided = crypto.createHash('sha256').update(token).digest();
    return crypto.timingSafeEqual(this.tokenDigest, provided);
  }

  idFor(relativePath) {
    return crypto.createHmac('sha256', this.fileIdKey).update(relativePath).digest('base64url');
  }

  async listFiles() {
    const files = [];
    const partials = new Map();
    const directories = [{ directory: this.directory, depth: 0 }];
    let entryCount = 0;
    let truncated = false;

    while (directories.length) {
      const current = directories.pop();
      let entries;
      try { entries = await fs.readdir(current.directory, { withFileTypes: true }); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
        throw error;
      }

      for (const entry of entries) {
        entryCount += 1;
        if (entryCount > MAX_DOWNLOAD_LIST_ENTRIES) {
          truncated = true;
          break;
        }
        const filename = path.join(current.directory, entry.name);
        if (entry.isDirectory() && current.depth < MAX_DOWNLOAD_DIRECTORY_DEPTH) {
          directories.push({ directory: filename, depth: current.depth + 1 });
          continue;
        }
        if (!entry.isFile()) continue;
        const relativePath = path.relative(this.directory, filename).split(path.sep).join('/');
        if (entry.name.endsWith('.part.json')) {
          const destination = filename.slice(0, -'.part.json'.length);
          partials.set(destination, {
            ...partials.get(destination),
            filename,
            metadataRelativePath: relativePath
          });
          continue;
        }
        let stats;
        try { stats = await fs.stat(filename); }
        catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        if (entry.name.endsWith('.part')) {
          const destination = filename.slice(0, -'.part'.length);
          partials.set(destination, {
            ...partials.get(destination),
            partialPath: filename,
            relativePath,
            stats
          });
          continue;
        }
        files.push({
          id: this.idFor(relativePath),
          name: relativePath,
          complete: true,
          bytes: stats.size
        });
      }
      if (truncated) break;
    }

    const now = Date.now();
    for (const [destination, part] of partials) {
      const partPath = part.partialPath || `${destination}.part`;
      let stats = part.stats;
      if (!stats) {
        try { stats = await fs.stat(partPath); }
        catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
      }
      let totalBytes = null;
      let downloadedBytes = stats.size;
      const metadataPath = part.filename || `${destination}.part.json`;
      try {
        const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
        if (Number.isSafeInteger(metadata.total) && metadata.total >= 0) totalBytes = metadata.total;
        if (Array.isArray(metadata.segment_progress) && metadata.segment_progress.every((value) => Number.isSafeInteger(value) && value >= 0)) {
          downloadedBytes = metadata.segment_progress.reduce((sum, value) => sum + value, 0);
        }
      } catch (error) {
        if (!['ENOENT', 'SyntaxError'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
      }
      const relativePath = part.relativePath || path.relative(this.directory, partPath).split(path.sep).join('/');
      files.push({
        id: this.idFor(relativePath),
        name: relativePath.slice(0, -'.part'.length),
        complete: false,
        active: now - stats.mtimeMs < ACTIVE_PARTIAL_AGE_MS,
        downloadedBytes,
        totalBytes
      });
    }

    files.sort((left, right) => left.name.localeCompare(right.name));
    return { files, truncated };
  }

  tokenFromRequest(request) {
    const authorization = request.headers.authorization;
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
      return authorization.slice('Bearer '.length);
    }
    return parseCookies(request.headers.cookie).get('quicktv_download') || '';
  }

  async handle(request, response, pathname) {
    if (this.closed) return sendJson(response, 410, { error: 'Download session has ended' });
    if (pathname === '/api/downloads/access') {
      if (request.method !== 'POST' || !this.authorized(this.tokenFromRequest(request))) {
        return sendJson(response, 401, { error: 'Download session is unavailable' });
      }
      const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      response.writeHead(204, {
        'set-cookie': `quicktv_download=${this.tokenFromRequest(request)}; Path=/api/downloads; HttpOnly; SameSite=Strict; Max-Age=28800${secure}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer'
      });
      response.end();
      return;
    }

    if (!this.authorized(this.tokenFromRequest(request))) {
      return sendJson(response, 401, { error: 'Download session is unavailable' });
    }
    if (request.method === 'GET' && pathname === '/api/downloads') {
      const { files, truncated } = await this.listFiles();
      if (files.some((file) => !file.complete && file.active)) this.onActivity();
      let freeBytes = null;
      try {
        const stats = await fs.statfs(this.directory);
        freeBytes = Number(stats.bavail) * Number(stats.bsize);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      return sendJson(response, 200, {
        directory: this.directory,
        ephemeral: true,
        freeBytes,
        storageLimitBytes: this.storageLimitBytes,
        truncated,
        files
      });
    }

    const match = pathname.match(/^\/api\/downloads\/files\/([A-Za-z0-9_-]{43})$/);
    if (!match || !['GET', 'HEAD', 'DELETE'].includes(request.method)) {
      return sendJson(response, 404, { error: 'Download not found' });
    }
    if (request.method === 'DELETE') {
      const { files } = await this.listFiles();
      const partial = files.find((item) => !item.complete && item.id === match[1]);
      if (!partial) return sendJson(response, 404, { error: 'Incomplete download not found' });
      if (partial.active) return sendJson(response, 409, { error: 'Pause the MovieBox download before discarding it' });
      const filename = path.resolve(this.directory, ...`${partial.name}.part`.split('/'));
      const relative = path.relative(this.directory, filename);
      if (relative.startsWith('..') || path.isAbsolute(relative)) return sendJson(response, 404, { error: 'Download not found' });
      let stats;
      try { stats = await fs.lstat(filename); }
      catch (error) {
        if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Incomplete download not found' });
        throw error;
      }
      if (!stats.isFile() || Date.now() - stats.mtimeMs < ACTIVE_PARTIAL_AGE_MS) {
        return sendJson(response, 409, { error: 'Pause the MovieBox download before discarding it' });
      }
      await fs.unlink(filename);
      await fs.unlink(`${filename}.json`).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      return sendJson(response, 200, { deleted: true });
    }
    if (request.method === 'GET' && this.activeResponses.size >= MAX_CONCURRENT_BROWSER_DOWNLOADS) {
      return sendJson(response, 429, { error: 'Too many active file downloads' });
    }

    const { files } = await this.listFiles();
    const file = files.find((item) => item.complete && item.id === match[1]);
    if (!file) return sendJson(response, 404, { error: 'Completed download not found' });
    const filename = path.resolve(this.directory, ...file.name.split('/'));
    const relative = path.relative(this.directory, filename);
    if (relative.startsWith('..') || path.isAbsolute(relative)) return sendJson(response, 404, { error: 'Download not found' });

    let handle;
    try {
      handle = await fs.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stats = await handle.stat();
      if (!stats.isFile()) {
        await handle.close();
        return sendJson(response, 404, { error: 'Download not found' });
      }
      const range = parseRange(request.headers.range, stats.size);
      if (range === false) {
        await handle.close();
        response.writeHead(416, {
          'content-range': `bytes */${stats.size}`,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store'
        });
        response.end();
        return;
      }
      const status = range ? 206 : 200;
      const start = range?.start || 0;
      const end = range?.end ?? stats.size - 1;
      response.writeHead(status, {
        'content-type': 'application/octet-stream',
        'content-length': stats.size === 0 ? 0 : end - start + 1,
        'content-disposition': contentDisposition(path.basename(filename)),
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(range ? { 'content-range': `bytes ${start}-${end}/${stats.size}` } : {})
      });
      if (request.method === 'HEAD' || stats.size === 0) {
        await handle.close();
        response.end();
        return;
      }
      const stream = handle.createReadStream({ start, end, highWaterMark: DOWNLOAD_STREAM_HIGH_WATER_MARK, autoClose: true });
      this.activeResponses.add(response);
      stream.on('data', this.onActivity);
      response.once('close', () => stream.destroy());
      try { await pipeline(stream, response); }
      finally { this.activeResponses.delete(response); }
    } catch (error) {
      if (handle) await handle.close().catch((closeError) => {
        if (closeError.code !== 'EBADF') throw closeError;
      });
      if (error.code === 'ENOENT' || error.code === 'ELOOP') {
        if (!response.headersSent) sendJson(response, 404, { error: 'Download not found' });
        return;
      }
      if (!response.destroyed && !response.headersSent) sendJson(response, 500, { error: 'Download transfer failed' });
      if (!response.destroyed) response.destroy();
    }
  }

  close() {
    this.closed = true;
    for (const response of this.activeResponses) response.destroy();
    this.activeResponses.clear();
  }
}

module.exports = { DownloadManager, parseRange, contentDisposition };
