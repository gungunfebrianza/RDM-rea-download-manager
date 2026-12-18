'use strict';

const crypto = require('node:crypto');
const { readJsonSafe, writeAtomic, writeAtomicAsync } = require('../core/safefile');
const { ERR, CodedError } = require('./errors');

const CODE_TTL_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_PENDING = 3;
const MAX_BROWSERS = 20;
const ENDED_KEEP_MS = 10 * 60 * 1000; // how long "why it ended" stays answerable
const CHECK_LETTERS = 'ACDEFHJKMNPRTUVWXY'; // no look-alikes (0/O, 1/I/L, 2/Z, 5/S, 8/B)

const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// What the person reads when a request ends, per reason.
const ENDINGS = {
  paired: { code: ERR.PAIR_EXPIRED, message: 'This pairing request was already used. Start again.' },
  expired: { code: ERR.PAIR_EXPIRED, message: 'The pairing request expired. Start again.' },
  too_many: { code: ERR.PAIR_TOO_MANY, message: 'Too many wrong codes. Start again.' },
  denied: { code: ERR.PAIR_DENIED, message: 'Pairing was refused in Rea DM.' },
  cancelled: { code: ERR.PAIR_CANCELLED, message: 'Pairing was cancelled.' },
  replaced: { code: ERR.PAIR_EXPIRED, message: 'A newer pairing request replaced this one. Start again.' },
};

/**
 * Pairs browser extensions with the app.
 *
 * A pairing starts in the extension (request). The app shows a six-digit code
 * and an Allow button. Either the person types the code into the extension
 * popup (confirm), or presses Allow in the app after checking that the short
 * check word matches the one the popup shows (approve, then the extension
 * collects its token with status). The code never leaves the app; the check
 * word is only for comparing, so knowing it pairs nothing.
 *
 * Every later request carries the token, so another extension cannot silently
 * push downloads into the app. Only a SHA-256 hash of each token is stored: no
 * file ever holds a token that could be replayed. The list lives in its own
 * file (fileStore), apart from the settings, so it never reaches the app window.
 *
 * store: { load(): Browser[], save(browsers: Browser[]) }
 * Browser = { id, name, hash, createdAt, lastSeen, extVersion }
 * onEvent: called with { type: 'request' | 'update', request } or
 *   { type: 'end', requestId, name, reason } so the app window follows along.
 */
class Pairing {
  constructor({ store, onEvent = () => {}, now = Date.now, setTimer = defaultTimer }) {
    this.store = store;
    this.onEvent = onEvent;
    this.now = now;
    this.setTimer = setTimer;
    this.pending = new Map(); // requestId -> { code, check, name, expiresAt, attempts, approved, timer }
    this.ended = new Map(); // requestId -> { reason, at }
    this.last = null; // { name, reason, at }: the last request that ended, for diagnostics
    this._hashBufCache = new Map(); // hex string -> Buffer (avoids hex decoding on every request)
  }

  _hashBuf(hex) {
    let buf = this._hashBufCache.get(hex);
    if (!buf) {
      buf = Buffer.from(hex, 'hex');
      if (this._hashBufCache.size > 64) this._hashBufCache.clear();
      this._hashBufCache.set(hex, buf);
    }
    return buf;
  }

  browsers() {
    const list = this.store.load();
    return Array.isArray(list) ? list.filter((b) => b && typeof b.hash === 'string') : [];
  }

  /** Public view for the app window: never includes the hash. */
  list() {
    return this.browsers().map(({ id, name, createdAt, lastSeen, extVersion }) => ({ id, name, createdAt, lastSeen, extVersion }));
  }

  /** What the app window shows for a waiting request (the code included: it is the app's to show). */
  view(requestId) {
    const p = this.pending.get(requestId);
    return p && { requestId, code: p.code, check: p.check, name: p.name, expiresAt: p.expiresAt, triesLeft: MAX_ATTEMPTS - p.attempts, approved: p.approved };
  }

  requests() {
    this._prune();
    return [...this.pending.keys()].map((id) => this.view(id));
  }

  _end(requestId, reason) {
    const p = this.pending.get(requestId);
    if (!p) return;
    p.timer?.cancel?.();
    this.pending.delete(requestId);
    const at = this.now();
    this.ended.set(requestId, { reason, at });
    for (const [id, e] of this.ended) if (at - e.at > ENDED_KEEP_MS || this.ended.size > 50) this.ended.delete(id);
    this.last = { name: p.name, reason, at };
    this.onEvent({ type: 'end', requestId, name: p.name, reason });
  }

  _prune() {
    const now = this.now();
    for (const [id, p] of this.pending) if (p.expiresAt <= now) this._end(id, 'expired');
  }

  /** Throws the coded error for a request that is not waiting any more. */
  _gone(requestId) {
    const ending = ENDINGS[this.ended.get(requestId)?.reason] || ENDINGS.expired;
    throw new CodedError(ending.code, ending.message);
  }

  request(name = '') {
    this._prune();
    // Bound how many codes can be waiting, so a looping client cannot flood the app with prompts.
    while (this.pending.size >= MAX_PENDING) this._end(this.pending.keys().next().value, 'replaced');
    const requestId = crypto.randomUUID();
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const check = Array.from({ length: 4 }, () => CHECK_LETTERS[crypto.randomInt(0, CHECK_LETTERS.length)]).join('');
    const entry = { code, check, name: String(name || 'Browser').slice(0, 80), expiresAt: this.now() + CODE_TTL_MS, attempts: 0, approved: false, timer: null };
    this.pending.set(requestId, entry);
    // The app window learns of the expiry even when the browser stopped asking.
    entry.timer = this.setTimer(() => this._prune(), CODE_TTL_MS + 50);
    this.onEvent({ type: 'request', request: this.view(requestId) });
    return { requestId, check, expiresAt: entry.expiresAt, triesLeft: MAX_ATTEMPTS };
  }

  _mint(requestId, extVersion) {
    const p = this.pending.get(requestId);
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    const list = this.browsers();
    list.push({ id: crypto.randomUUID(), name: p.name, hash: hash(token), createdAt: now, lastSeen: now, extVersion: String(extVersion).slice(0, 40) });
    while (list.length > MAX_BROWSERS) list.shift();
    this.store.save(list);
    this._end(requestId, 'paired');
    return token;
  }

  /** Returns the new token, or throws a CodedError. Wrong codes count against the request. */
  confirm(requestId, code, extVersion = '') {
    this._prune();
    const p = this.pending.get(requestId);
    if (!p) this._gone(requestId);
    const given = Buffer.from(String(code || '').replace(/\D/g, '').padEnd(6, 'x').slice(0, 6));
    if (!crypto.timingSafeEqual(given, Buffer.from(p.code))) {
      p.attempts++;
      if (p.attempts >= MAX_ATTEMPTS) {
        this._end(requestId, 'too_many');
        this._gone(requestId);
      }
      const triesLeft = MAX_ATTEMPTS - p.attempts;
      this.onEvent({ type: 'update', request: this.view(requestId) });
      throw new CodedError(ERR.PAIR_WRONG_CODE, `Wrong code. ${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left.`, { triesLeft });
    }
    return this._mint(requestId, extVersion);
  }

  /** The person pressed Allow in the app. The extension collects the token with status(). */
  approve(requestId) {
    this._prune();
    const p = this.pending.get(requestId);
    if (!p) return false;
    p.approved = true;
    this.onEvent({ type: 'update', request: this.view(requestId) });
    return true;
  }

  deny(requestId) {
    this._end(requestId, 'denied');
  }

  /** The extension gave up (the person pressed Cancel in the popup). */
  cancel(requestId) {
    this._end(requestId, 'cancelled');
  }

  /**
   * Asked by the extension while it waits: { state: 'waiting', expiresAt, triesLeft },
   * or { state: 'paired', token } once the person pressed Allow. Throws a
   * CodedError saying why when the request is over.
   */
  status(requestId, extVersion = '') {
    this._prune();
    const p = this.pending.get(requestId);
    if (!p) this._gone(requestId);
    if (p.approved) return { state: 'paired', token: this._mint(requestId, extVersion) };
    return { state: 'waiting', expiresAt: p.expiresAt, triesLeft: MAX_ATTEMPTS - p.attempts };
  }

  /** The paired browser for this token, or null. */
  check(token) {
    if (!token || typeof token !== 'string') return null;
    const want = Buffer.from(hash(token), 'hex');
    let match = null;
    for (const b of this.browsers()) {
      const have = this._hashBuf(b.hash);
      if (have.length === want.length && crypto.timingSafeEqual(have, want)) match = b;
    }
    return match;
  }

  /** Record that a paired browser was heard from. Saves asynchronously at most once a minute per browser. */
  touch(browser, extVersion = '') {
    const now = this.now();
    if (now - (browser.lastSeen || 0) < 60000 && (!extVersion || extVersion === browser.extVersion)) return;
    const list = this.browsers().map((b) => (b.id === browser.id ? { ...b, lastSeen: now, extVersion: extVersion || b.extVersion } : b));
    if (typeof this.store.saveAsync === 'function') this.store.saveAsync(list);
    else this.store.save(list);
  }

  revoke(id) {
    this.store.save(this.browsers().filter((b) => b.id !== id));
  }

  lastSeen() {
    return this.browsers().reduce((t, b) => Math.max(t, b.lastSeen || 0), 0) || null;
  }
}

function defaultTimer(fn, ms) {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return { cancel: () => clearTimeout(t) };
}

/** The sentence the app shows for a reason a request ended. */
const endingMessage = (reason) => (ENDINGS[reason] || ENDINGS.expired).message;

/**
 * Keeps the paired browsers in `file` (browsers.json next to settings.json).
 * legacy: entries an older version kept in settings.json, moved here once.
 */
function fileStore(file, legacy = []) {
  let cache = null; // read once: Pairing asks on every request
  let pendingWrite = Promise.resolve();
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
      cache = list;
      writeAtomic(file, JSON.stringify(list, null, 2), { backup: true });
    },
    saveAsync(list) {
      cache = list;
      const text = JSON.stringify(list, null, 2);
      pendingWrite = pendingWrite
        .catch(() => {}) // previous async touch write failed; try again with latest list
        .then(() => writeAtomicAsync(file, text, { backup: true }));
      pendingWrite.catch(() => {}); // best-effort lastSeen persistence
    },
  };
}

module.exports = { Pairing, fileStore, endingMessage, CODE_TTL_MS, MAX_ATTEMPTS };
