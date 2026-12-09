'use strict';

const crypto = require('node:crypto');
const { readJsonSafe, writeAtomic } = require('../core/safefile');

const CODE_TTL_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PENDING = 3;
const MAX_BROWSERS = 20;

const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/**
 * Pairs browser extensions with the app.
 *
 * A pairing starts in the extension (request) and the app shows a six-digit
 * code. The person types that code into the extension popup (confirm), which
 * receives a random token. Every later request carries the token, so another
 * extension cannot silently push downloads into the app.
 *
 * Only a SHA-256 hash of each token is stored: no file ever holds a token that
 * could be replayed. The list lives in its own file (fileStore), apart from the
 * settings, so it never reaches the app window.
 *
 * store: { load(): Browser[], save(browsers: Browser[]) }
 * Browser = { id, name, hash, createdAt, lastSeen, extVersion }
 */
class Pairing {
  constructor({ store, onCode = () => {}, now = Date.now }) {
    this.store = store;
    this.onCode = onCode;
    this.now = now;
    this.pending = new Map(); // requestId -> { code, name, expiresAt, attempts }
  }

  browsers() {
    const list = this.store.load();
    return Array.isArray(list) ? list.filter((b) => b && typeof b.hash === 'string') : [];
  }

  /** Public view for the app window: never includes the hash. */
  list() {
    return this.browsers().map(({ id, name, createdAt, lastSeen, extVersion }) => ({ id, name, createdAt, lastSeen, extVersion }));
  }

  _prune() {
    const now = this.now();
    for (const [id, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(id);
  }

  request(name = '') {
    this._prune();
    // Bound how many codes can be waiting, so a looping client cannot flood the app with prompts.
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value);
    const requestId = crypto.randomUUID();
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const entry = { code, name: String(name || 'Browser').slice(0, 80), expiresAt: this.now() + CODE_TTL_MS, attempts: 0 };
    this.pending.set(requestId, entry);
    this.onCode({ requestId, code, name: entry.name, expiresAt: entry.expiresAt });
    return { requestId, expiresAt: entry.expiresAt };
  }

  /** Returns the new token, or throws. Wrong codes count against the request. */
  confirm(requestId, code, extVersion = '') {
    this._prune();
    const p = this.pending.get(requestId);
    if (!p) throw new Error('Pairing request expired. Start again.');
    const given = Buffer.from(String(code || '').replace(/\D/g, '').padEnd(6, 'x').slice(0, 6));
    if (!crypto.timingSafeEqual(given, Buffer.from(p.code))) {
      p.attempts++;
      if (p.attempts >= MAX_ATTEMPTS) {
        this.pending.delete(requestId);
        throw new Error('Too many wrong codes. Start again.');
      }
      throw new Error('Wrong code');
    }
    this.pending.delete(requestId);
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    const list = this.browsers();
    list.push({ id: crypto.randomUUID(), name: p.name, hash: hash(token), createdAt: now, lastSeen: now, extVersion: String(extVersion).slice(0, 40) });
    while (list.length > MAX_BROWSERS) list.shift();
    this.store.save(list);
    return token;
  }

  /** The paired browser for this token, or null. */
  check(token) {
    if (!token || typeof token !== 'string') return null;
    const want = Buffer.from(hash(token), 'hex');
    let match = null;
    for (const b of this.browsers()) {
      const have = Buffer.from(b.hash, 'hex');
      if (have.length === want.length && crypto.timingSafeEqual(have, want)) match = b;
    }
    return match;
  }

  /** Record that a paired browser was heard from. Saves at most once a minute per browser. */
  touch(browser, extVersion = '') {
    const now = this.now();
    if (now - (browser.lastSeen || 0) < 60000 && (!extVersion || extVersion === browser.extVersion)) return;
    const list = this.browsers().map((b) => (b.id === browser.id ? { ...b, lastSeen: now, extVersion: extVersion || b.extVersion } : b));
    this.store.save(list);
  }

  revoke(id) {
    this.store.save(this.browsers().filter((b) => b.id !== id));
  }

  lastSeen() {
    return this.browsers().reduce((t, b) => Math.max(t, b.lastSeen || 0), 0) || null;
  }
}

/**
 * Keeps the paired browsers in `file` (browsers.json next to settings.json).
 * legacy: entries an older version kept in settings.json, moved here once.
 */
function fileStore(file, legacy = []) {
  let cache = null; // read once: Pairing asks on every request
  return {
    load() {
      if (cache) return cache;
      const r = readJsonSafe(file, Array.isArray);
      if (r.data) cache = r.data;
      else if (r.source === 'none' && !r.quarantined && Array.isArray(legacy) && legacy.length) {
        writeAtomic(file, JSON.stringify(legacy, null, 2));
        cache = legacy;
      } else cache = [];
      return cache;
    },
    save(list) {
      writeAtomic(file, JSON.stringify(list, null, 2), { backup: true });
      cache = list;
    },
  };
}

module.exports = { Pairing, fileStore, CODE_TTL_MS, MAX_ATTEMPTS };
