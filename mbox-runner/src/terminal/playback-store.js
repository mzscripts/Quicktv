'use strict';

const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 2 * 60_000;
const MAX_RECORDS_PER_SESSION = 8;

function configuredTtl(value = process.env.PLAYBACK_REFERENCE_TTL_MS) {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed >= 10_000 && parsed <= 10 * 60_000 ? parsed : DEFAULT_TTL_MS;
}

class PlaybackStore {
  constructor({ ttlMs = configuredTtl(), maxRecords = MAX_RECORDS_PER_SESSION, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxRecords = maxRecords;
    this.now = now;
    this.sessions = new WeakMap();
  }

  recordsFor(session) {
    let records = this.sessions.get(session);
    if (!records) { records = new Map(); this.sessions.set(session, records); }
    return records;
  }

  create(session, sensitive, metadata) {
    const records = this.recordsFor(session);
    this.expire(session);
    if (records.size >= this.maxRecords) return null;
    const reference = crypto.randomBytes(32).toString('base64url');
    const eventId = crypto.randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    const expiryTimer = setTimeout(() => records.delete(reference), this.ttlMs);
    expiryTimer.unref();
    records.set(reference, { sensitive, metadata, eventId, expiresAt, expiryTimer });
    return { eventId, reference, expiresAt, ttlMs: this.ttlMs, metadata };
  }

  get(session, reference) {
    if (typeof reference !== 'string') return null;
    this.expire(session);
    return this.sessions.get(session)?.get(reference) || null;
  }

  consume(session, reference) {
    const record = this.get(session, reference);
    if (!record) return null;
    this.delete(session, reference);
    return record;
  }

  delete(session, reference) {
    const records = this.sessions.get(session);
    const record = records?.get(reference);
    if (!record) return false;
    clearTimeout(record.expiryTimer);
    return records.delete(reference);
  }

  expire(session) {
    const records = this.sessions.get(session);
    if (!records) return;
    const now = this.now();
    for (const [reference, record] of records) if (record.expiresAt <= now) this.delete(session, reference);
  }

  clear(session) {
    const records = this.sessions.get(session);
    if (records) for (const record of records.values()) clearTimeout(record.expiryTimer);
    this.sessions.delete(session);
  }
}

module.exports = { PlaybackStore, DEFAULT_TTL_MS, MAX_RECORDS_PER_SESSION, configuredTtl };
