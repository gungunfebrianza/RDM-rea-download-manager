'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { request, probe, parseContentRange, detectWafBlock } = require('./http');
const { Limiter } = require('./limiter');

// Each worker coalesces up to WRITE_BUF_SIZE bytes before writing to disk.
// Half of a split must exceed that buffer so an in-flight write can never
// cross a new segment boundary.
const WRITE_BUF_SIZE = 1024 * 1024;
const MAX_WRITE_BUF_SIZE = 2 * 1024 * 1024;
const HIGH_SPEED_WRITE_BUF_SIZE = 4 * 1024 * 1024;
const MIN_SPLIT = 2 * 1024 * 1024;
const TAIL_MIN_SPLIT = 256 * 1024;
const SPEED_WINDOW_MS = 4000;
const WRITE_IDLE_MS = 50;
const WRITE_MAX_AGE_MS = 200;
const RAMP_START_CONNS = 8;
const RAMP_STEP_CONNS = 4;
const RAMP_INTERVAL_MS = 1500;
const DEFAULT_STALL_MS = 8000;
const PART_EXT = '.rdmpart';
// Free space kept in reserve on top of what the file itself needs.
const SPACE_MARGIN = 16 * 1024 * 1024;

function hostOfUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Under `node --test` (or RDM_STRICT=1) every write re-checks the byte accounting
// and fails the download loudly on a mismatch instead of saving a bad list.
const STRICT = !!(process.env.RDM_STRICT || process.env.NODE_TEST_CONTEXT);

const mb = (n) => `${Math.ceil(n / 1048576)} MB`;
const snapshot = (segments) => (segments || []).map(({ start, end, pos }) => ({ start, end, pos }));
const pathExists = (p) =>
  fsp.access(p).then(
    () => true,
    () => false
  );

function trimChunks(chunks, limit) {
  if (limit <= 0) return { list: [], len: 0 };
  const list = [];
  let len = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, limit - len);
    if (take <= 0) break;
    list.push(take === c.length ? c : c.subarray(0, take));
    len += take;
  }
  return { list, len };
}

/**
 * Validate segments loaded from disk. They must be in order, contiguous and cover
 * the whole file, each with start <= pos <= end + 1; otherwise a resume could leave
 * a hole of zeros in the file. Returns cleaned copies, or null if unusable.
 */
function sanitizeSegments(segments, size) {
  if (!Array.isArray(segments) || !segments.length || !(size > 0)) return null;
  const out = [];
  for (const s of segments) {
    if (!s || ![s.start, s.end, s.pos].every(Number.isSafeInteger)) return null;
    out.push({ start: s.start, end: s.end, pos: s.pos, ...(s.finished ? { finished: true } : {}) });
  }
  out.sort((a, b) => a.start - b.start);
  if (out[0].start !== 0 || out[out.length - 1].end !== size - 1) return null;
  for (let i = 0; i < out.length; i++) {
    const s = out[i];
    if (s.end < s.start || (i && s.start !== out[i - 1].end + 1)) return null;
    s.pos = Math.min(Math.max(s.pos, s.start), s.end + 1);
    if (s.pos <= s.end) delete s.finished;
  }
  return out;
}

/** Throws if the byte accounting of a running download is inconsistent. */
function checkAccounting(r) {
  let sum = 0;
  for (const s of r.segments) {
    if (s.pos < s.start || (s.end !== -1 && s.pos > s.end + 1)) {
      throw new Error(`Segment accounting broken: start ${s.start} pos ${s.pos} end ${s.end}`);
    }
    sum += s.pos - s.start;
  }
  if (sum !== r.downloaded) throw new Error(`Byte count drifted: counted ${r.downloaded}, segments hold ${sum}`);
  if (r.size > 0 && r.downloaded > r.size) throw new Error(`Byte count ${r.downloaded} exceeds size ${r.size}`);
}

/**
 * Fold every finished, idle segment into the range that follows it: the merged
 * range starts earlier but resumes from the same position, so nothing is fetched
 * twice. Keeps the list (and the saved file) from growing with every split.
 */
function compactSegments(segments, busy = () => false) {
  for (let i = 0; i < segments.length - 1; ) {
    const a = segments[i];
    const b = segments[i + 1];
    if (a.end !== -1 && a.pos === a.end + 1 && !a.active && !busy(a) && b.start === a.end + 1) {
      b.start = a.start;
      segments.splice(i, 1);
    } else {
      i++;
    }
  }
  return segments;
}

// Write a batch of buffers in one scatter-gather call, handling any short write.
async function writeAll(fh, chunks, pos) {
  let off = pos;
  let idx = 0;
  let skip = 0;
  while (idx < chunks.length) {
    const slice = skip ? [chunks[idx].subarray(skip), ...chunks.slice(idx + 1)] : idx ? chunks.slice(idx) : chunks;
    const { bytesWritten } = await fh.writev(slice, off);
    if (bytesWritten <= 0) throw new Error('Short write to disk');
    off += bytesWritten;
    let rem = bytesWritten;
    while (idx < chunks.length && rem > 0) {
      const avail = chunks[idx].length - skip;
      if (rem >= avail) {
        rem -= avail;
        idx++;
        skip = 0;
      } else {
        skip += rem;
        rem = 0;
      }
    }
  }
}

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

function parseRetryAfterMs(value) {
  if (!value) return 0;
  const s = String(value).trim();
  if (/^\d+$/.test(s)) return Math.min(60000, Math.max(0, Number(s) * 1000));
  const at = Date.parse(s);
  if (Number.isFinite(at)) return Math.min(60000, Math.max(0, at - Date.now()));
  return 0;
}

function splitExt(name) {
  const ext = path.extname(name);
  return [name.slice(0, name.length - ext.length), ext];
}

// Move src to dest without ever replacing an existing dest (a plain rename
// overwrites on Windows). Returns false if dest exists. A hard link is atomic;
// file systems without links fall back to an exclusive copy.
async function moveNoClobber(src, dest) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.link(src, dest);
      break;
    } catch (err) {
      if (err.code === 'EEXIST') return false;
      if ((err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 5) {
        await sleep(200); // antivirus often holds a fresh file for a moment
        continue;
      }
      try {
        await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        break;
      } catch (e2) {
        if (e2.code === 'EEXIST') return false;
        await fsp.rm(dest, { force: true }).catch(() => {});
        throw e2;
      }
    }
  }
  // dest now holds the data; failing to delete the part file must not fail the download.
  await fsp.rm(src, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  return true;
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
    this._clock = ctx.clock || { now: () => performance.now(), setTimeout, clearTimeout };
    this.limiter = new Limiter(record.speedLimit || 0);
    this.workers = new Map();
    this._workerMeta = new Map();
    this.abort = null;
    this.fh = null;
    this._durable = null; // segment positions known to be on disk (fsynced) while running
    this._ckBusy = false;
    this.speed = 0;
    this.received = 0; // bytes taken off the network since this object was made
    this.retryState = null;
    this._connCap = null;
    this._rampCap = null;
    this._rampLastSpeed = 0;
    this._rampLastAt = 0;
    this._speedSamples = [];
    this._lastBytes = record.downloaded || 0;
    this._lastTime = this._now();
  }

  _now() {
    return this._clock.now();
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

  _opts(signal = this.abort?.signal) {
    return {
      referer: this.r.referer,
      cookies: this.r.cookies,
      userAgent: this.r.userAgent,
      auth: this.r.auth,
      authorization: this.r.authorization,
      extraHeaders: this.r.extraHeaders || null,
      signal,
      timeout: this.ctx.timeout || 30000,
    };
  }

  async _uniqueName(name) {
    const [base, ext] = splitExt(name);
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? name : `${base} (${i})${ext}`;
      const full = path.join(this.r.dir, candidate);
      const taken =
        (this.ctx.isNameTaken && this.ctx.isNameTaken(this.r.dir, candidate, this.r.id)) ||
        (await pathExists(full)) ||
        (await pathExists(full + PART_EXT));
      if (!taken) return candidate;
    }
  }

  sampleSpeed() {
    const now = this._now();
    if (!this.running) {
      this.speed = 0;
      this._speedSamples.length = 0;
      return 0;
    }
    const bytes = this.r.downloaded;
    this._speedSamples.push({ t: now, bytes });
    const cutoff = now - SPEED_WINDOW_MS;
    while (this._speedSamples.length > 2 && this._speedSamples[1].t <= cutoff) {
      this._speedSamples.shift();
    }
    const oldest = this._speedSamples[0];
    const dt = (now - oldest.t) / 1000;
    if (dt > 0) {
      this.speed = Math.max(0, (bytes - oldest.bytes) / dt);
    }
    this._lastBytes = bytes;
    this._lastTime = now;

    // Update per-worker moving speeds and detect stalled / straggler connections.
    const activeSpeeds = [];
    for (const [seg, meta] of this._workerMeta) {
      const wdt = (now - meta.lastSampleAt) / 1000;
      if (wdt >= 0.25) {
        const inst = Math.max(0, (meta.bytes - meta.lastSampleBytes) / wdt);
        meta.speed = meta.speed > 0 ? meta.speed * 0.55 + inst * 0.45 : inst;
        meta.lastSampleBytes = meta.bytes;
        meta.lastSampleAt = now;
      }
      seg.speed = Math.round(meta.speed);
      if (meta.speed > 0) activeSpeeds.push(meta.speed);
    }

    // Adaptive ramp-up for high connection counts (> 8): grow concurrency while
    // aggregate throughput keeps scaling, avoiding burst-429s at t=0.
    const configured = Math.max(1, this.r.resumable ? this.r.connections || 8 : 1);
    const hardCap = this._connCap ? Math.min(configured, this._connCap) : configured;
    if (this._rampCap && this._rampCap < hardCap && now - this._rampLastAt >= RAMP_INTERVAL_MS) {
      const improved = this._rampLastSpeed <= 0 || this.speed >= this._rampLastSpeed * 1.05;
      this._rampLastAt = now;
      if (improved) {
        this._rampLastSpeed = Math.max(this._rampLastSpeed, this.speed);
        this._rampCap = Math.min(hardCap, this._rampCap + RAMP_STEP_CONNS);
        this._fill();
      }
    }

    this._checkWorkerHealth(now, activeSpeeds);
    return this.speed;
  }

  _checkWorkerHealth(now, activeSpeeds) {
    if (!this.r.resumable || !this.running || this.abort?.signal.aborted) return;
    // Do not treat intentional rate-limiting as a stall.
    const limited = (this.limiter.rate > 0 && this.limiter.rate < 512 * 1024) ||
      (this.ctx.globalLimiter?.rate > 0 && this.ctx.globalLimiter.rate < 512 * 1024);
    if (limited) return;

    const stallMs = this.ctx.stallTimeoutMs || DEFAULT_STALL_MS;
    activeSpeeds.sort((a, b) => a - b);
    const median = activeSpeeds.length >= 2 ? activeSpeeds[Math.floor(activeSpeeds.length / 2)] : 0;

    for (const [seg, meta] of this._workerMeta) {
      if (seg.finished || !seg.active) continue;
      const idleFor = now - meta.lastDataAt;
      if (idleFor >= stallMs && now - meta.startedAt >= stallMs) {
        seg.stalled = true;
        if (meta.reqAbort && !meta.reqAbort.signal.aborted) {
          meta.lastDataAt = now;
          meta.reqAbort.abort(new Error('Connection stalled'));
        }
        continue;
      }
      seg.stalled = false;
      // Straggler hedging: if a socket crawls at <15% of peer median for 5s and still
      // has substantial remaining bytes, split half of its range onto a fresh socket.
      if (median >= 256 * 1024 && meta.speed < median * 0.15 && now - meta.startedAt >= 5000) {
        meta.slowTicks = (meta.slowTicks || 0) + 1;
        const rem = seg.end >= 0 ? seg.end - (seg.pos + (seg.inflight || 0)) + 1 : 0;
        if (meta.slowTicks >= 5 && rem >= 2 * TAIL_MIN_SPLIT) {
          meta.slowTicks = 0;
          const mid = seg.pos + (seg.inflight || 0) + Math.floor(rem / 2);
          const nextSeg = { start: mid, end: seg.end, pos: mid };
          seg.end = mid - 1;
          const idx = this.r.segments.indexOf(seg);
          if (idx >= 0) {
            this.r.segments.splice(idx + 1, 0, nextSeg);
            this._spawn(nextSeg);
          }
        }
      } else {
        meta.slowTicks = 0;
      }
    }
  }

  async start() {
    if (this.running || this.r.status === 'completed') return;
    this.abort = new AbortController();
    this._failed = false;
    this.retryState = null;
    const hostCap = this.ctx.getHostConnCap?.(hostOfUrl(this.r.finalUrl || this.r.url));
    this._connCap = hostCap > 0 ? hostCap : null;
    this._rampCap = null;
    this._rampLastSpeed = 0;
    this._rampLastAt = this._now();
    this.r.error = null;
    this.r.wafBlocked = false;
    if (this.r.resumable && this.r.size > 0 && this.r.segments?.length) {
      // A damaged list must not resume with overlapping or missing ranges: start over instead.
      this.r.segments = sanitizeSegments(this.r.segments, this.r.size) || [];
    }
    this.r.downloaded = (this.r.segments || []).reduce((n, s) => n + Math.max(0, s.pos - s.start), 0);
    this._lastBytes = this.r.downloaded;
    this._lastTime = this._now();
    this._speedSamples = [{ t: this._lastTime, bytes: this.r.downloaded }];
    // What the list file may record: positions from before this run are already durable.
    this._durable = snapshot(this.r.segments);
    this._set({ status: 'connecting' });
    let failure = null;
    try {
      await this._run();
    } catch (err) {
      failure = err;
    }
    const aborted = !!failure && this.abort.signal.aborted && !this._failed;
    // Release the file before reporting: a restart must not open a second handle,
    // and the positions saved after this point must be fully on disk.
    await this._release();
    this.abort = null;
    this.speed = 0;
    if (!failure) {
      this._set({ status: 'completed', completedAt: Date.now(), wafBlocked: false });
      this.emit('done', this);
    } else if (aborted) {
      this._set({ status: 'paused' });
    } else {
      this._set({ status: 'error', error: failure.message, wafBlocked: !!failure.wafBlocked, lastTry: Date.now() });
      this.emit('failed', this, failure);
    }
  }

  async _release() {
    this.workers.clear();
    this._workerMeta.clear();
    this.retryState = null;
    this._rampCap = null;
    for (const s of this.r.segments || []) {
      delete s.active;
      delete s.inflight;
      delete s.speed;
      delete s.stalled;
      delete s.retrying;
    }
    if (this.r.segments?.length > 1) compactSegments(this.r.segments);
    const fh = this.fh;
    this.fh = null;
    this._durable = null;
    if (fh) {
      await fh.sync().catch(() => {});
      await fh.close().catch(() => {});
    }
  }

  /**
   * Flush written data to disk, then remember the positions it covered. The saved
   * list may only claim bytes that survive a power cut, so it reads _durable.
   */
  async checkpoint() {
    const fh = this.fh;
    if (!fh || !this.abort || this._ckBusy) return false;
    this._ckBusy = true;
    const snap = snapshot(this.r.segments); // pos moves only after its write, so this is all written
    try {
      await fh.sync();
      if (this.fh === fh && this.abort) this._durable = snap;
      return true;
    } catch {
      return false;
    } finally {
      this._ckBusy = false;
    }
  }

  /** Segments as they may be saved: durable positions while running, live ones otherwise. */
  savedSegments() {
    return this._durable || snapshot(this.r.segments);
  }

  async _ensureSpace(needed) {
    if (!(needed > 0) || typeof fsp.statfs !== 'function') return;
    let free;
    try {
      const s = await fsp.statfs(this.r.dir);
      free = Number(s.bavail) * Number(s.bsize);
    } catch {
      return; // cannot tell on this file system: let the writes decide
    }
    if (Number.isFinite(free) && free < needed + SPACE_MARGIN) {
      const err = new Error(`Not enough disk space: ${mb(needed)} needed, ${mb(free)} free`);
      err.fatal = true;
      throw err;
    }
  }

  pause() {
    if (this.abort) this.abort.abort();
  }

  async _run() {
    const r = this.r;
    const canResume = r.resumable && r.size > 0 && r.segments?.length && (await pathExists(this.partPath()));

    if (canResume) {
      await fsp.mkdir(r.dir, { recursive: true });
      this.fh = await fsp.open(this.partPath(), 'r+');
      await this._ensureSpace(r.size - r.downloaded);
      const want = Math.max(1, r.connections || 8);
      if (want > RAMP_START_CONNS) {
        this._rampCap = RAMP_START_CONNS;
        this._rampLastAt = this._now();
        this._rampLastSpeed = 0;
      }
      this._set({ status: 'downloading' });
    } else {
      let p;
      const startUrl = r.finalUrl || r.url;
      try {
        p = await probe(startUrl, this._opts());
      } catch (err) {
        if (r.finalUrl && r.finalUrl !== r.url && !this.abort.signal.aborted) {
          r.finalUrl = '';
          p = await probe(r.url, this._opts());
        } else {
          throw err;
        }
      }
      try {
        if (!r.filenameLocked) r.filename = p.filename;
        r.finalUrl = p.finalUrl;
        if (!r.filenameReserved && this.ctx.onNamed) this.ctx.onNamed(r);
        await fsp.mkdir(r.dir, { recursive: true });
        if (!r.filenameReserved) {
          r.filename = await this._uniqueName(r.filename);
          r.filenameReserved = true;
          this.ctx.reserveName?.(r.dir, r.filename, r.id);
        }
        await this._ensureSpace(p.size);
        r.size = p.size;
        r.resumable = p.resumable;
        r.etag = p.etag;
        r.lastModified = p.lastModified;
        r.serverDigest = p.serverDigest || null;
        r.mime = p.mime;
        r.downloaded = 0;
        this._lastBytes = 0;
        const hostCap = this.ctx.getHostConnCap?.(hostOfUrl(r.finalUrl || r.url));
        if (hostCap > 0) this._connCap = this._connCap ? Math.min(this._connCap, hostCap) : hostCap;
        const configured = Math.max(1, p.resumable ? r.connections || 8 : 1);
        const capped = this._connCap ? Math.min(configured, this._connCap) : configured;
        const want = capped > RAMP_START_CONNS ? RAMP_START_CONNS : capped;
        if (p.resumable && capped > RAMP_START_CONNS) {
          this._rampCap = RAMP_START_CONNS;
          this._rampLastAt = this._now();
          this._rampLastSpeed = 0;
        }
        const parts = p.resumable && p.size >= 2 * MIN_SPLIT ? Math.min(want, Math.floor(p.size / MIN_SPLIT)) : 1;
        if (parts > 1) {
          const chunk = Math.floor(p.size / parts);
          r.segments = [];
          for (let i = 0; i < parts; i++) {
            const start = i * chunk;
            const end = i === parts - 1 ? p.size - 1 : (i + 1) * chunk - 1;
            r.segments.push({ start, end, pos: start });
          }
        } else {
          r.segments = [{ start: 0, end: p.size > 0 ? p.size - 1 : -1, pos: 0 }];
        }
        this.fh = await fsp.open(this.partPath(), 'w+');
        if (p.resumable && p.size >= MIN_SPLIT) {
          // Preallocate target size to reduce fragmentation and avoid repeated EOF extensions.
          await this.fh.truncate(p.size).catch(() => {}); // best-effort: some virtual filesystems disallow sparse truncate
        }
        this._durable = snapshot(r.segments);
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

    const left = r.segments.filter((s) => !s.finished && (s.end === -1 || s.pos <= s.end));
    if (left.length) throw new Error('Download ended with missing ranges');

    await this.fh.sync(); // the data must be on disk before the file takes its final name
    await this.fh.close();
    this.fh = null;
    if (r.size > 0) {
      const { size } = await fsp.stat(this.partPath());
      if (size !== r.size) throw new Error(`Size mismatch: expected ${r.size}, got ${size}`);
    }
    const part = this.partPath(); // follows r.filename, so read it before a rename below
    // Someone may create the final name at any moment: never replace, take the next free name.
    for (let tries = 0; !(await moveNoClobber(part, this.finalPath())); tries++) {
      if (tries >= 100) throw new Error('Could not find a free file name');
      r.filename = await this._uniqueName(r.filename);
    }
    r.segments = [{ start: 0, end: Math.max(0, r.size - 1), pos: r.size }];
  }

  _spawn(seg, res = null) {
    seg.active = true;
    seg.speed = 0;
    seg.stalled = false;
    seg.retrying = false;
    const now = this._now();
    this._workerMeta.set(seg, {
      bytes: 0,
      lastSampleBytes: 0,
      lastSampleAt: now,
      speed: 0,
      startedAt: now,
      lastDataAt: now,
      slowTicks: 0,
      reqAbort: null,
    });
    const p = this._worker(seg, res).finally(() => {
      seg.active = false;
      seg.speed = 0;
      seg.stalled = false;
      seg.retrying = false;
      this._workerMeta.delete(seg);
      this.workers.delete(seg);
      if (!this.abort?.signal.aborted) this._fill();
    });
    p.catch(() => {}); // observed through Promise.race in _run
    this.workers.set(seg, p);
  }

  // Keep the connection count topped up: first resume idle unfinished ranges,
  // then split the largest active range in two (with smaller tail splits for stragglers).
  _fill() {
    const r = this.r;
    if (!this.abort || this.abort.signal.aborted) return;
    const configured = Math.max(1, r.resumable ? r.connections || 8 : 1);
    let max = this._connCap ? Math.min(configured, this._connCap) : configured;
    if (this._rampCap) max = Math.min(max, this._rampCap);

    for (const s of r.segments) {
      if (this.workers.size >= max) return;
      if (!s.active && !s.finished && (s.end === -1 || s.pos <= s.end)) this._spawn(s);
    }
    if (!r.resumable) return;

    const totalRemaining = r.size > 0 ? Math.max(0, r.size - r.downloaded) : 0;
    const tailMode = totalRemaining > 0 && totalRemaining < 4 * MIN_SPLIT;

    // A write already in flight will land below the split point, so measure from past it.
    compactSegments(r.segments, (s) => this.workers.has(s));
    const free = (s) => s.end - (s.pos + (s.inflight || 0)) + 1;
    while (this.workers.size < max) {
      let best = null;
      let minThreshold = 2 * MIN_SPLIT - 1;
      for (const s of r.segments) {
        if (s.active && free(s) > (best ? free(best) : minThreshold)) best = s;
      }
      if (!best && tailMode) {
        minThreshold = 2 * TAIL_MIN_SPLIT - 1;
        for (const s of r.segments) {
          if (s.active && free(s) > (best ? free(best) : minThreshold)) best = s;
        }
      }
      if (!best) return;
      const mid = best.pos + (best.inflight || 0) + Math.floor(free(best) / 2);
      const seg = { start: mid, end: best.end, pos: mid };
      best.end = mid - 1;
      r.segments.splice(r.segments.indexOf(best) + 1, 0, seg);
      this._spawn(seg);
    }
  }

  _writeBufLimit(seg) {
    if (this.ctx.writeBufferBytes) return Math.max(65536, this.ctx.writeBufferBytes);
    const rem = seg.end >= 0 ? seg.end - seg.pos + 1 : -1;
    let base = WRITE_BUF_SIZE;
    if (this.speed > 80 * 1024 * 1024 && (rem < 0 || rem >= 4 * MIN_SPLIT)) base = HIGH_SPEED_WRITE_BUF_SIZE;
    else if (this.speed > 20 * 1024 * 1024) base = MAX_WRITE_BUF_SIZE;
    if (rem > 0 && rem < 2 * MIN_SPLIT) return Math.max(65536, Math.min(base, Math.floor(rem / 2)));
    return base;
  }

  async _worker(seg, res) {
    const r = this.r;
    const signal = this.abort.signal;
    const maxRetries = this.ctx.maxRetries ?? 8;
    let attempts = 0;

    while (!seg.finished && (seg.end === -1 || seg.pos <= seg.end)) {
      if (signal.aborted) {
        res?.destroy();
        throw new Error('aborted');
      }
      let reqEnd = -1; // bounded end requested on this HTTP response (-1 if open-ended)
      let pending = [];
      let pendingBytes = 0;
      let pendingSince = 0;
      let lastChunkAt = 0;
      let inflightBytes = 0;
      let idleTimer = null;
      let flushing = null;
      let writeErr = null;
      let reqAbort = null;
      let onParentAbort = null;
      const meta = this._workerMeta.get(seg);

      const clearIdle = () => {
        if (idleTimer) {
          this._clock.clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const clearReqAbort = () => {
        if (onParentAbort) {
          signal.removeEventListener('abort', onParentAbort);
          onParentAbort = null;
        }
        if (meta && meta.reqAbort === reqAbort) meta.reqAbort = null;
        reqAbort = null;
      };

      const flush = () => {
        clearIdle();
        if (!pendingBytes && !flushing) return Promise.resolve();
        const prev = flushing || Promise.resolve();
        const batch = pending;
        const batchBytes = pendingBytes;
        pending = [];
        pendingBytes = 0;
        pendingSince = 0;
        if (!batchBytes) return prev;
        inflightBytes += batchBytes;
        const run = prev.then(async () => {
          try {
            if (writeErr || !this.fh) return;
            let list = batch;
            let len = batchBytes;
            if (seg.end !== -1) {
              const room = seg.end - seg.pos + 1;
              if (room <= 0) return;
              if (len > room) ({ list, len } = trimChunks(batch, room));
            }
            if (!len) return;
            seg.inflight = len;
            try {
              await writeAll(this.fh, list, seg.pos);
            } finally {
              seg.inflight = 0;
            }
            // _fill may have moved seg.end while the write ran: bytes past it belong to
            // the new range, which counts them itself.
            const kept = seg.end === -1 ? len : Math.min(len, Math.max(0, seg.end - seg.pos + 1));
            seg.pos += kept;
            r.downloaded += kept;
            if (STRICT) {
              try {
                checkAccounting(r);
              } catch (err) {
                err.fatal = true;
                throw err;
              }
            }
            attempts = 0;
            if (this.retryState) this.retryState = null;
          } catch (err) {
            writeErr = err;
            res?.destroy(); // wake for-await without emitting an unhandled error event
          } finally {
            inflightBytes -= batchBytes;
          }
        });
        flushing = run.finally(() => {
          if (flushing === run) flushing = null;
        });
        return run;
      };

      const scheduleIdle = (delay) => {
        const armedAt = lastChunkAt;
        idleTimer = this._clock.setTimeout(() => {
          idleTimer = null;
          if (!pendingBytes) return;
          if (lastChunkAt > armedAt) {
            const remaining = WRITE_IDLE_MS - (this._now() - lastChunkAt);
            if (remaining > 4) return scheduleIdle(remaining);
          }
          flush();
        }, delay);
      };

      const armIdle = () => {
        lastChunkAt = this._now();
        if (!idleTimer && pendingBytes) scheduleIdle(WRITE_IDLE_MS);
      };

      try {
        if (!res) {
          reqAbort = new AbortController();
          onParentAbort = () => reqAbort?.abort(new Error('aborted'));
          signal.addEventListener('abort', onParentAbort, { once: true });
          if (meta) {
            meta.reqAbort = reqAbort;
            meta.lastDataAt = this._now();
            meta.startedAt = this._now();
          }
          reqEnd = r.resumable && seg.end >= 0 ? seg.end : -1;
          const extra = r.resumable ? { Range: reqEnd >= 0 ? `bytes=${seg.pos}-${reqEnd}` : `bytes=${seg.pos}-` } : {};
          // If the server file changed since the first byte, it answers 200 instead of 206.
          const validator = (r.etag && !r.etag.startsWith('W/') ? r.etag : '') || r.lastModified || '';
          if (r.resumable && validator) extra['If-Range'] = validator;
          ({ res } = await request(r.finalUrl || r.url, this._opts(reqAbort.signal), extra));
          if (res.statusCode >= 400) {
            const waf = detectWafBlock(res.statusCode, res.headers);
            const err = new Error(waf ? `Blocked by site protection (HTTP ${res.statusCode}) — try Download via Browser` : `HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
            err.statusCode = res.statusCode;
            err.wafBlocked = waf;
            err.retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
            err.fatal = waf || isFatalHttp(res.statusCode);
            if (res.statusCode === 429 || res.statusCode === 503) {
              const cur = this._connCap || r.connections || 8;
              this._connCap = Math.max(1, Math.floor(cur / 2));
              this.ctx.onHostRateLimit?.(hostOfUrl(r.finalUrl || r.url), this._connCap);
            }
            throw err;
          }
          if (r.resumable) {
            if (res.statusCode === 200 && validator) {
              const err = new Error('The file changed on the server since the download began; use Redownload');
              err.fatal = true;
              throw err;
            }
            if (res.statusCode !== 206) throw new Error('Server stopped accepting range requests');
            // Never write bytes at a position the server did not actually send for it.
            const cr = parseContentRange(res.headers['content-range']);
            if (!cr || cr.start !== seg.pos) throw new Error('Server answered with the wrong byte range');
            if (cr.total > 0 && r.size > 0 && cr.total !== r.size) {
              const err = new Error('The file size changed on the server; use Redownload');
              err.fatal = true;
              throw err;
            }
          }
          if (!r.resumable && seg.pos > 0) {
            // No resume support: start over from byte 0.
            r.downloaded -= seg.pos - seg.start;
            seg.pos = 0;
          }
        }
        seg.retrying = false;

        const bufLimit = this._writeBufLimit(seg);
        for await (const chunk of res) {
          if (writeErr) throw writeErr;
          if (meta) {
            meta.lastDataAt = this._now();
            seg.stalled = false;
          }
          let buf = chunk;
          if (seg.end !== -1) {
            const room = seg.end - (seg.pos + inflightBytes + pendingBytes) + 1;
            if (room <= 0) break;
            if (buf.length > room) buf = buf.subarray(0, room);
          }
          await this.limiter.take(buf.length, signal);
          if (this.ctx.globalLimiter) await this.ctx.globalLimiter.take(buf.length, signal);
          if (writeErr) throw writeErr;
          if (signal.aborted) break;
          if (seg.end !== -1) {
            const room = seg.end - (seg.pos + inflightBytes + pendingBytes) + 1;
            if (room <= 0) break;
            if (buf.length > room) buf = buf.subarray(0, room);
          }
          if (pendingBytes > 0 && pendingBytes + buf.length > bufLimit) {
            await flush();
            if (writeErr) throw writeErr;
          }
          if (!pendingBytes) pendingSince = this._now();
          pending.push(buf);
          pendingBytes += buf.length;
          this.received += buf.length; // taken off the network, written or not
          if (meta) meta.bytes += buf.length;

          const doneSeg = seg.end !== -1 && seg.pos + inflightBytes + pendingBytes > seg.end;
          if (doneSeg) {
            await flush();
            break;
          }
          if (pendingBytes >= bufLimit || this._now() - pendingSince >= WRITE_MAX_AGE_MS) {
            // Double-buffer: wait for any prior write, then start this batch while the socket keeps reading.
            if (flushing) await flushing;
            if (writeErr) throw writeErr;
            flush();
          } else {
            armIdle();
          }
        }
        clearReqAbort();
        await flush();
        if (writeErr) throw writeErr;
        // Reuse the warm keep-alive socket when a bounded response completed cleanly.
        if (reqEnd >= 0 && reqEnd === seg.end && res.complete) {
          res.resume();
        } else {
          res.destroy();
        }
        res = null;
        if (signal.aborted) throw new Error('aborted');
        if (seg.end === -1) {
          // Unknown length: the stream ending is the end of the file (including 0-byte files).
          seg.end = seg.pos - 1;
          seg.finished = true;
          r.size = seg.pos;
          return;
        }
        if (seg.pos <= seg.end) throw new Error('Connection closed early');
        seg.finished = true;
      } catch (err) {
        clearReqAbort();
        clearIdle();
        await flush(); // commit accepted bytes and never leave a write in flight
        if (res) res.destroy();
        res = null;
        const fatalErr = writeErr || err;
        if (signal.aborted && !writeErr) throw err;
        if (fatalErr.code === 'ENOSPC' || fatalErr.code === 'EDQUOT') fatalErr.fatal = true; // a full disk will not fix itself
        if (fatalErr.fatal || ++attempts > maxRetries) throw fatalErr;
        seg.retrying = true;
        const baseWait = Math.min(30000, 500 * 2 ** attempts);
        const jitter = Math.round(baseWait * (0.85 + Math.random() * 0.3));
        const waitMs = Math.max(jitter, fatalErr.retryAfterMs || 0);
        this.retryState = { attempt: attempts, max: maxRetries, nextAt: Date.now() + waitMs, error: fatalErr.message };
        this.emit('retry', this, fatalErr);
        await sleep(waitMs, signal);
        seg.retrying = false;
        if (!signal.aborted && this.retryState?.attempt === attempts) this.retryState = null;
      }
    }
  }
}

module.exports = { Download, PART_EXT, MIN_SPLIT, WRITE_BUF_SIZE, sanitizeSegments, compactSegments, checkAccounting };
