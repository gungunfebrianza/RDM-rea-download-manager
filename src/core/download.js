'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { request, probe } = require('./http');
const { Limiter } = require('./limiter');

// A segment is never split below this size; half of it must exceed the largest
// chunk a socket can deliver so an in-flight write never crosses a new boundary.
const MIN_SPLIT = 1024 * 1024;
const PART_EXT = '.rdmpart';

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

function isFatalHttp(code) {
  return code >= 400 && code < 500 && code !== 408 && code !== 429;
}

function splitExt(name) {
  const ext = path.extname(name);
  return [name.slice(0, name.length - ext.length), ext];
}

/**
 * One file transfer. Splits the file into byte ranges and keeps up to
 * `connections` sockets busy: whenever a connection finishes its range it
 * takes over the second half of the largest range still in progress.
 */
class Download extends EventEmitter {
  constructor(record, ctx = {}) {
    super();
    this.r = record;
    this.ctx = ctx;
    this.limiter = new Limiter(record.speedLimit || 0);
    this.workers = new Map();
    this.abort = null;
    this.fh = null;
    this.speed = 0;
    this._lastBytes = record.downloaded || 0;
    this._lastTime = Date.now();
  }

  get id() {
    return this.r.id;
  }

  get running() {
    return !!this.abort;
  }

  partPath() {
    return path.join(this.r.dir, this.r.filename + PART_EXT);
  }

  finalPath() {
    return path.join(this.r.dir, this.r.filename);
  }

  setSpeedLimit(bytesPerSec) {
    this.r.speedLimit = bytesPerSec;
    this.limiter.setRate(bytesPerSec);
  }

  _set(patch) {
    Object.assign(this.r, patch);
    this.emit('update', this);
  }

  _opts() {
    return {
      referer: this.r.referer,
      cookies: this.r.cookies,
      userAgent: this.r.userAgent,
      auth: this.r.auth,
      signal: this.abort?.signal,
      timeout: this.ctx.timeout || 30000,
    };
  }

  _uniqueName(name) {
    const [base, ext] = splitExt(name);
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? name : `${base} (${i})${ext}`;
      const full = path.join(this.r.dir, candidate);
      const taken =
        fs.existsSync(full) ||
        fs.existsSync(full + PART_EXT) ||
        (this.ctx.isNameTaken && this.ctx.isNameTaken(this.r.dir, candidate, this.r.id));
      if (!taken) return candidate;
    }
  }

  sampleSpeed() {
    const now = Date.now();
    const dt = (now - this._lastTime) / 1000;
    if (dt <= 0) return this.speed;
    const inst = Math.max(0, (this.r.downloaded - this._lastBytes) / dt);
    this.speed = this.running ? this.speed * 0.6 + inst * 0.4 : 0;
    this._lastBytes = this.r.downloaded;
    this._lastTime = now;
    return this.speed;
  }

  async start() {
    if (this.running || this.r.status === 'completed') return;
    this.abort = new AbortController();
    this._failed = false;
    this.r.error = null;
    this.r.downloaded = (this.r.segments || []).reduce((n, s) => n + Math.max(0, s.pos - s.start), 0);
    this._lastBytes = this.r.downloaded;
    this._set({ status: 'connecting' });
    try {
      await this._run();
      this.abort = null;
      this.speed = 0;
      this._set({ status: 'completed', completedAt: Date.now() });
      this.emit('done', this);
    } catch (err) {
      const aborted = this.abort?.signal.aborted && !this._failed;
      this.abort = null;
      this.speed = 0;
      if (aborted) {
        this._set({ status: 'paused' });
      } else {
        this._set({ status: 'error', error: err.message, lastTry: Date.now() });
        this.emit('failed', this, err);
      }
    } finally {
      this.workers.clear();
      for (const s of this.r.segments || []) delete s.active;
      if (this.fh) {
        await this.fh.close().catch(() => {});
        this.fh = null;
      }
    }
  }

  pause() {
    if (this.abort) this.abort.abort();
  }

  async _run() {
    const r = this.r;
    const canResume = r.resumable && r.size > 0 && r.segments?.length && fs.existsSync(this.partPath());

    if (canResume) {
      await fsp.mkdir(r.dir, { recursive: true });
      this.fh = await fsp.open(this.partPath(), 'r+');
      this._set({ status: 'downloading' });
    } else {
      const p = await probe(r.url, this._opts());
      try {
        if (!r.filenameLocked) r.filename = p.filename;
        r.finalUrl = p.finalUrl;
        if (!r.filenameReserved && this.ctx.onNamed) this.ctx.onNamed(r);
        await fsp.mkdir(r.dir, { recursive: true });
        if (!r.filenameReserved) {
          r.filename = this._uniqueName(r.filename);
          r.filenameReserved = true;
        }
        r.size = p.size;
        r.resumable = p.resumable;
        r.mime = p.mime;
        r.downloaded = 0;
        this._lastBytes = 0;
        r.segments = [{ start: 0, end: p.size > 0 ? p.size - 1 : -1, pos: 0 }];
        this.fh = await fsp.open(this.partPath(), 'w+');
        this._set({ status: 'downloading' });
      } catch (err) {
        p.res.destroy(); // no worker took over the probe's connection
        throw err;
      }
      this._spawn(r.segments[0], p.res);
    }

    this._fill();
    while (this.workers.size) {
      // A failed worker rejects; let the others notice the abort before rethrowing.
      try {
        await Promise.race(this.workers.values());
      } catch (err) {
        if (!this.abort.signal.aborted) {
          this._failed = true; // so start() reports an error, not a pause
          this.abort.abort();
        }
        // Never leave while a worker may still write to the file handle.
        while (this.workers.size) await Promise.allSettled([...this.workers.values()]);
        throw err;
      }
    }
    if (this.abort.signal.aborted) throw new Error('aborted');

    const left = r.segments.filter((s) => s.end === -1 || s.pos <= s.end);
    if (left.length) throw new Error('Download ended with missing ranges');

    await this.fh.close();
    this.fh = null;
    if (r.size > 0) {
      const { size } = await fsp.stat(this.partPath());
      if (size !== r.size) throw new Error(`Size mismatch: expected ${r.size}, got ${size}`);
    }
    const part = this.partPath(); // follows r.filename, so read it before a rename below
    if (fs.existsSync(this.finalPath())) r.filename = this._uniqueName(r.filename);
    await fsp.rename(part, this.finalPath());
    r.segments = [{ start: 0, end: Math.max(0, r.size - 1), pos: r.size }];
  }

  _spawn(seg, res = null) {
    seg.active = true;
    const p = this._worker(seg, res).finally(() => {
      seg.active = false;
      this.workers.delete(seg);
      if (!this.abort?.signal.aborted) this._fill();
    });
    p.catch(() => {}); // observed through Promise.race in _run
    this.workers.set(seg, p);
  }

  // Keep the connection count topped up: first resume idle unfinished ranges,
  // then split the largest active range in two.
  _fill() {
    const r = this.r;
    if (!this.abort || this.abort.signal.aborted) return;
    const max = Math.max(1, r.resumable ? r.connections || 8 : 1);

    for (const s of r.segments) {
      if (this.workers.size >= max) return;
      if (!s.active && (s.end === -1 || s.pos <= s.end)) this._spawn(s);
    }
    if (!r.resumable) return;

    while (this.workers.size < max) {
      let best = null;
      for (const s of r.segments) {
        if (s.active && s.end - s.pos + 1 > (best ? best.end - best.pos + 1 : 2 * MIN_SPLIT - 1)) best = s;
      }
      if (!best) return;
      const mid = best.pos + Math.floor((best.end - best.pos + 1) / 2);
      const seg = { start: mid, end: best.end, pos: mid };
      best.end = mid - 1;
      r.segments.splice(r.segments.indexOf(best) + 1, 0, seg);
      this._spawn(seg);
    }
  }

  async _worker(seg, res) {
    const r = this.r;
    const signal = this.abort.signal;
    const maxRetries = this.ctx.maxRetries ?? 8;
    let attempts = 0;

    while (seg.end === -1 || seg.pos <= seg.end) {
      if (signal.aborted) {
        res?.destroy();
        throw new Error('aborted');
      }
      try {
        if (!res) {
          const extra = r.resumable ? { Range: `bytes=${seg.pos}-` } : {};
          ({ res } = await request(r.finalUrl || r.url, this._opts(), extra));
          if (res.statusCode >= 400) {
            const err = new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
            err.fatal = isFatalHttp(res.statusCode);
            throw err;
          }
          if (r.resumable && res.statusCode !== 206) {
            throw new Error('Server stopped accepting range requests');
          }
          if (!r.resumable && seg.pos > 0) {
            // No resume support: start over from byte 0.
            r.downloaded -= seg.pos - seg.start;
            seg.pos = 0;
          }
        }

        for await (const chunk of res) {
          let buf = chunk;
          if (seg.end !== -1) {
            const room = seg.end - seg.pos + 1;
            if (room <= 0) break;
            if (buf.length > room) buf = buf.subarray(0, room);
          }
          await this.limiter.take(buf.length);
          if (this.ctx.globalLimiter) await this.ctx.globalLimiter.take(buf.length);
          if (signal.aborted) break;
          await this.fh.write(buf, 0, buf.length, seg.pos);
          seg.pos += buf.length;
          r.downloaded += buf.length;
          attempts = 0;
          if (seg.end !== -1 && seg.pos > seg.end) break;
        }
        res.destroy();
        res = null;
        if (signal.aborted) throw new Error('aborted');
        if (seg.end === -1) {
          // Unknown length: the stream ending is the end of the file.
          seg.end = seg.pos - 1;
          r.size = seg.pos;
          return;
        }
        if (seg.pos <= seg.end) throw new Error('Connection closed early');
      } catch (err) {
        if (res) res.destroy();
        res = null;
        if (signal.aborted) throw err;
        if (err.fatal || ++attempts > maxRetries) throw err;
        this.emit('retry', this, err);
        await sleep(Math.min(30000, 500 * 2 ** attempts), signal);
      }
    }
  }
}

module.exports = { Download, PART_EXT, MIN_SPLIT };
