'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { request, probe, parseContentRange, detectWafBlock } = require('./http');
const { Limiter } = require('./limiter');

// Each worker coalesces up to WRITE_BUF_SIZE bytes into a reusable ping-pong slab
// before writing to disk. Half of a split must exceed that buffer so an in-flight
// write can never cross a new segment boundary.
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
const TAIL_RACE_MS = 2500;
const WIN_SPARSE_MIN_BYTES = 16 * 1024 * 1024;
const MID_TRANSFER_SPACE_CHECK_BYTES = 64 * 1024 * 1024;
const PREFETCH_PROBE_TTL_MS = 30000;
const PART_EXT = '.rdmpart';
// Free space kept in reserve on top of what the file itself needs.
const SPACE_MARGIN = 16 * 1024 * 1024;

/** Mark a Windows NTFS file sparse so random-offset writes near EOF do not trigger synchronous multi-GB zero-fills. */
function markSparseWindows(filePath) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('fsutil', ['sparse', 'setflag', filePath], { timeout: 3000, windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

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
    this._rampPrevCap = 0;
    this._bytesSinceSpaceCheck = 0;
    this._spaceCheckBusy = false;
    this._tailRaceAbort = null;
    this._mirrorIndex = 0;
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

  _allSources() {
    const primary = this.r.finalUrl || this.r.url;
    const mirrors = Array.isArray(this.r.mirrors) ? this.r.mirrors.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
    const list = [primary, ...mirrors.filter((m) => m !== primary)];
    return list;
  }

  _currentSourceUrl() {
    const list = this._allSources();
    return list[this._mirrorIndex % list.length] || this.r.finalUrl || this.r.url;
  }

  _advanceMirror() {
    const list = this._allSources();
    if (list.length <= 1) return false;
    if (this._mirrorIndex + 1 < list.length) {
      this._mirrorIndex++;
      this.r.activeMirror = list[this._mirrorIndex];
      return true;
    }
    return false;
  }

  _opts(signal = this.abort?.signal) {
    return {
      referer: this.r.referer,
      cookies: this.r.cookies,
      userAgent: this.r.userAgent,
      auth: this.r.auth,
      authorization: this.r.authorization,
      extraHeaders: this.r.extraHeaders || null,
      proxy: this.ctx.getProxyForUrl?.(this._currentSourceUrl()) || null,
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

    // Adaptive AIMD / throughput-gradient controller for high connection counts (> 8):
    // grow concurrency while throughput scales, hold on plateau, and step back if
    // adding connections actively degrades aggregate throughput (congestion/bufferbloat).
    const configured = Math.max(1, this.r.resumable ? this.r.connections || 8 : 1);
    const hardCap = this._connCap ? Math.min(configured, this._connCap) : configured;
    if (this._rampCap && now - this._rampLastAt >= RAMP_INTERVAL_MS) {
      this._rampLastAt = now;
      if (this._rampPrevCap && this._rampLastSpeed > 0 && this.speed > 0 && this.speed < this._rampLastSpeed * 0.9) {
        // Adding connections hurt throughput: step back toward the prior better concurrency.
        this._rampCap = Math.max(RAMP_START_CONNS, this._rampPrevCap);
        this._rampPrevCap = 0;
      } else if (this._rampCap < hardCap && (this._rampLastSpeed <= 0 || this.speed >= this._rampLastSpeed * 1.04)) {
        this._rampPrevCap = this._rampCap;
        this._rampLastSpeed = Math.max(this._rampLastSpeed, this.speed);
        this._rampCap = Math.min(hardCap, this._rampCap + RAMP_STEP_CONNS);
        this._fill();
      } else {
        this._rampPrevCap = 0;
      }
    }

    this._checkWorkerHealth(now, activeSpeeds);
    return this.speed;
  }

  _effectiveMaxConns() {
    const r = this.r;
    const configured = Math.max(1, r.resumable ? r.connections || 8 : 1);
    let max = this._connCap ? Math.min(configured, this._connCap) : configured;
    if (this._rampCap) max = Math.min(max, this._rampCap);
    return Math.max(1, max);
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
    const maxConns = this._effectiveMaxConns();

    for (const [seg, meta] of this._workerMeta) {
      if (seg.finished || !seg.active) continue;
      const idleFor = now - meta.lastDataAt;
      if (idleFor >= stallMs && now - meta.startedAt >= stallMs) {
        seg.stalled = true;
        if (meta.reqAbort && !meta.reqAbort.signal.aborted) {
          meta.lastDataAt = now;
          meta.stallAborted = true;
          meta.reqAbort.abort(new Error('Connection stalled'));
        }
        continue;
      }
      seg.stalled = false;
      // Straggler hedging: if a socket crawls at <15% of peer median for >= 5s and still
      // has substantial remaining bytes, split its remaining range onto a fresh socket
      // (weighted so the faster fresh socket takes ~75%) while respecting maxConns.
      if (median >= 256 * 1024 && meta.speed < median * 0.15 && now - meta.startedAt >= 5000) {
        if (!meta.slowSince) meta.slowSince = now;
        const rem = seg.end >= 0 ? seg.end - (seg.pos + (seg.inflight || 0)) + 1 : 0;
        if (now - meta.slowSince >= 5000 && rem >= 2 * TAIL_MIN_SPLIT) {
          meta.slowSince = 0;
          if (this.workers.size < maxConns) {
            const ratio = Math.min(0.8, Math.max(0.5, median / Math.max(1, median + meta.speed)));
            const keepBytes = Math.max(TAIL_MIN_SPLIT, Math.floor(rem * (1 - ratio)));
            const mid = seg.pos + (seg.inflight || 0) + keepBytes;
            if (mid <= seg.end) {
              const nextSeg = { start: mid, end: seg.end, pos: mid };
              seg.end = mid - 1;
              const idx = this.r.segments.indexOf(seg);
              if (idx >= 0) {
                this.r.segments.splice(idx + 1, 0, nextSeg);
                this._spawn(nextSeg);
              }
            }
          } else if (meta.reqAbort && !meta.reqAbort.signal.aborted) {
            // Already at connection cap: replace the crawling socket directly.
            meta.stallAborted = true;
            meta.reqAbort.abort(new Error('Connection stalled'));
          }
        }
      } else {
        meta.slowSince = 0;
      }

      // Speculative tail racing: when a single final segment with <= 512 KB left crawls
      // or idles for >= 2.5s, race a duplicate request for that exact tail range and
      // cancel the loser on first bytes.
      if (
        this.workers.size === 1 &&
        !this._tailRaceAbort &&
        seg.end >= 0 &&
        this.r.size > 0 &&
        this.r.size - this.r.downloaded <= 2 * TAIL_MIN_SPLIT &&
        idleFor >= TAIL_RACE_MS &&
        now - meta.startedAt >= TAIL_RACE_MS &&
        meta.reqAbort &&
        !meta.reqAbort.signal.aborted
      ) {
        this._startTailRace(seg, meta);
      }
    }
  }

  _startTailRace(seg, meta) {
    const startPos = seg.pos + (seg.inflight || 0);
    if (seg.end < startPos || !this.abort || this.abort.signal.aborted) return;
    const raceAc = new AbortController();
    this._tailRaceAbort = raceAc;
    const onMainAbort = () => raceAc.abort(new Error('aborted'));
    this.abort.signal.addEventListener('abort', onMainAbort, { once: true });
    const cleanup = () => {
      this.abort?.signal.removeEventListener('abort', onMainAbort);
      if (this._tailRaceAbort === raceAc) this._tailRaceAbort = null;
    };
    const extra = { Range: `bytes=${startPos}-${seg.end}` };
    const validator = (this.r.etag && !this.r.etag.startsWith('W/') ? this.r.etag : '') || this.r.lastModified || '';
    if (validator) extra['If-Range'] = validator;
    request(this.r.finalUrl || this.r.url, { ...this._opts(raceAc.signal), parallelSocket: true }, extra)
      .then(({ res }) => {
        if (raceAc.signal.aborted || seg.finished || seg.pos > startPos) {
          res.destroy();
          return;
        }
        if (res.statusCode !== 206) {
          res.destroy();
          return;
        }
        const cr = parseContentRange(res.headers['content-range']);
        if (!cr || cr.start !== startPos) {
          res.destroy();
          return;
        }
        // Race winner arrived first: hand this warm response to the segment worker and abort the slow socket.
        meta.tailWinnerRes = res;
        meta.tailWinnerEnd = seg.end;
        meta.tailWinnerStart = startPos;
        meta.stallAborted = true;
        meta.reqAbort?.abort(new Error('Tail race superseded'));
      })
      .catch(() => {}) // speculative tail race failure is harmless: original worker continues
      .finally(cleanup);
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
    if (this._tailRaceAbort) {
      this._tailRaceAbort.abort(new Error('aborted'));
      this._tailRaceAbort = null;
    }
    this.workers.clear();
    this._workerMeta.clear();
    this.retryState = null;
    this._rampCap = null;
    this._rampPrevCap = 0;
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
      // datasync avoids inode metadata barriers on Linux/macOS once preallocated; final close still runs full sync().
      if (typeof fh.datasync === 'function' && process.platform !== 'win32') await fh.datasync();
      else await fh.sync();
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
      let p = null;
      let usedPrefetch = false;
      const pref = r.prefetchedProbe;
      delete r.prefetchedProbe;
      if (pref && pref.resumable && pref.size > 0 && Date.now() - (pref.at || 0) < PREFETCH_PROBE_TTL_MS) {
        p = pref;
        usedPrefetch = true;
      } else {
        const sources = this._allSources();
        let lastProbeErr = null;
        for (let mi = 0; mi < sources.length; mi++) {
          this._mirrorIndex = mi;
          const tryUrl = sources[mi];
          try {
            p = await probe(tryUrl, this._opts());
            if (mi > 0) r.activeMirror = tryUrl;
            lastProbeErr = null;
            break;
          } catch (err) {
            lastProbeErr = err;
            if (this.abort.signal.aborted) break;
            if (mi === 0 && r.finalUrl && r.finalUrl !== r.url) {
              r.finalUrl = '';
              try {
                p = await probe(r.url, this._opts());
                lastProbeErr = null;
                break;
              } catch (e2) {
                lastProbeErr = e2;
              }
            }
          }
        }
        if (lastProbeErr) throw lastProbeErr;
      }
      try {
        if (!r.filenameLocked && p.filename) r.filename = p.filename;
        if (p.finalUrl) r.finalUrl = p.finalUrl;
        if (p.redirectChain?.length) r.redirectChain = p.redirectChain;
        if (p.responseHeaders) r.responseHeaders = p.responseHeaders;
        if (p.httpVersion) r.httpVersion = p.httpVersion;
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
        r.etag = p.etag || '';
        r.lastModified = p.lastModified || '';
        r.serverDigest = p.serverDigest || null;
        r.mime = p.mime || '';
        r.downloaded = 0;
        this._lastBytes = 0;
        this._bytesSinceSpaceCheck = 0;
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
          // On Windows NTFS, calling truncate without FSCTL_SET_SPARSE forces a
          // synchronous multi-GB zero-fill when the last segment writes near EOF.
          if (process.platform === 'win32') {
            if (p.size >= WIN_SPARSE_MIN_BYTES && (await markSparseWindows(this.partPath()))) {
              await this.fh.truncate(p.size).catch(() => {}); // best-effort sparse preallocation
            }
          } else {
            await this.fh.truncate(p.size).catch(() => {}); // best-effort: some virtual filesystems disallow sparse truncate
          }
        }
        this._durable = snapshot(r.segments);
        this._set({ status: 'downloading' });
      } catch (err) {
        p.res?.destroy(); // no worker took over the probe's connection
        throw err;
      }
      if (!usedPrefetch && p.res) this._spawn(r.segments[0], p.res);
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
      slowSince: 0,
      stallAborted: false,
      tailWinnerRes: null,
      tailWinnerEnd: -1,
      tailWinnerStart: -1,
      reqAbort: null,
    });
    const p = this._worker(seg, res).finally(() => {
      seg.active = false;
      seg.speed = 0;
      seg.stalled = false;
      seg.retrying = false;
      const m = this._workerMeta.get(seg);
      if (m?.tailWinnerRes) {
        m.tailWinnerRes.destroy();
        m.tailWinnerRes = null;
      }
      this._workerMeta.delete(seg);
      this.workers.delete(seg);
      if (!this.abort?.signal.aborted) this._fill();
    });
    p.catch(() => {}); // observed through Promise.race in _run
    this.workers.set(seg, p);
  }

  // Keep the connection count topped up: first resume idle unfinished ranges,
  // then split the active range with the longest ETA (or largest remaining bytes
  // during warm-up), biasing the split ratio toward the faster new socket.
  _fill() {
    const r = this.r;
    if (!this.abort || this.abort.signal.aborted) return;
    const max = this._effectiveMaxConns();

    for (const s of r.segments) {
      if (this.workers.size >= max) return;
      if (!s.active && !s.finished && (s.end === -1 || s.pos <= s.end)) this._spawn(s);
    }
    if (!r.resumable) return;

    const totalRemaining = r.size > 0 ? Math.max(0, r.size - r.downloaded) : 0;
    const tailMode = totalRemaining > 0 && totalRemaining < 4 * MIN_SPLIT;
    const now = this._now();

    // Compute peer median speed for ETA scoring and speed-weighted split ratios.
    const speeds = [];
    for (const m of this._workerMeta.values()) {
      if (m.speed > 0 && now - m.startedAt >= 1500) speeds.push(m.speed);
    }
    speeds.sort((a, b) => a - b);
    const peerMedian = speeds.length ? speeds[Math.floor(speeds.length / 2)] : 0;

    // A write already in flight will land below the split point, so measure from past it.
    compactSegments(r.segments, (s) => this.workers.has(s));
    const free = (s) => s.end - (s.pos + (s.inflight || 0)) + 1;
    const score = (s) => {
      const rem = free(s);
      const m = this._workerMeta.get(s);
      if (peerMedian > 0 && m && now - m.startedAt >= 1500) {
        const effSpeed = Math.max(m.speed, peerMedian * 0.05);
        return rem / effSpeed; // estimated seconds remaining
      }
      return peerMedian > 0 ? rem / peerMedian : rem;
    };

    while (this.workers.size < max) {
      let best = null;
      let bestScore = -1;
      const pick = (minThreshold) => {
        best = null;
        bestScore = -1;
        for (const s of r.segments) {
          if (!s.active || free(s) <= minThreshold) continue;
          const sc = score(s);
          if (sc > bestScore) {
            best = s;
            bestScore = sc;
          }
        }
      };
      pick(2 * MIN_SPLIT - 1);
      if (!best && tailMode) pick(2 * TAIL_MIN_SPLIT - 1);
      if (!best) return;

      const rem = free(best);
      const m = this._workerMeta.get(best);
      const minHalf = tailMode ? TAIL_MIN_SPLIT : MIN_SPLIT;
      let newShare = 0.5;
      if (peerMedian > 0 && m && now - m.startedAt >= 1500 && m.speed > 0) {
        newShare = Math.min(0.8, Math.max(0.35, peerMedian / (peerMedian + m.speed)));
      }
      const keepBytes = Math.min(rem - minHalf, Math.max(minHalf, Math.floor(rem * (1 - newShare))));
      const mid = best.pos + (best.inflight || 0) + keepBytes;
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

  _maybeCheckMidTransferSpace(writtenBytes) {
    this._bytesSinceSpaceCheck += writtenBytes;
    if (this._spaceCheckBusy || this._bytesSinceSpaceCheck < MID_TRANSFER_SPACE_CHECK_BYTES) return;
    this._bytesSinceSpaceCheck = 0;
    const remaining = this.r.size > 0 ? Math.max(0, this.r.size - this.r.downloaded) : SPACE_MARGIN;
    this._spaceCheckBusy = true;
    this._ensureSpace(remaining)
      .catch((err) => {
        if (this.abort && !this.abort.signal.aborted) {
          this._failed = true;
          this.abort.abort(err);
        }
      })
      .finally(() => (this._spaceCheckBusy = false));
  }

  async _worker(seg, res) {
    const r = this.r;
    const signal = this.abort.signal;
    const maxRetries = this.ctx.maxRetries ?? 8;
    let attempts = 0;
    // Two reusable ping-pong slabs per worker: avoids passing hundreds of 16 KB buffers to writev
    // and keeps memory bounded while overlapping socket reads with disk writes.
    const slabs = [null, null];
    let slabIdx = 0;

    while (!seg.finished && (seg.end === -1 || seg.pos <= seg.end)) {
      if (signal.aborted) {
        res?.destroy();
        throw new Error('aborted');
      }
      let reqEnd = -1; // bounded end requested on this HTTP response (-1 if open-ended)
      let bufLimit = this._writeBufLimit(seg);
      let activeSlab = null;
      let pendingBytes = 0;
      let pendingSince = 0;
      let lastChunkAt = 0;
      let inflightBytes = 0;
      let idleTimer = null;
      let flushing = null;
      let writeErr = null;
      let reqAbort = null;
      let onParentAbort = null;
      let onResAbort = null;
      let curRes = res;
      const meta = this._workerMeta.get(seg);

      const ensureSlab = (minSize) => {
        const cap = Math.max(minSize, bufLimit);
        let s = slabs[slabIdx];
        if (!s || s.length < cap) {
          s = Buffer.allocUnsafe(cap);
          slabs[slabIdx] = s;
        }
        return s;
      };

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
        if (onResAbort && reqAbort) {
          reqAbort.signal.removeEventListener('abort', onResAbort);
          onResAbort = null;
        }
        if (meta && meta.reqAbort === reqAbort) meta.reqAbort = null;
        reqAbort = null;
      };

      const flush = () => {
        clearIdle();
        if (!pendingBytes && !flushing) return Promise.resolve();
        const prev = flushing || Promise.resolve();
        const batchSlab = activeSlab;
        const batchBytes = pendingBytes;
        activeSlab = null;
        pendingBytes = 0;
        pendingSince = 0;
        // Dynamically re-evaluate buffer target as throughput scales.
        bufLimit = this._writeBufLimit(seg);
        if (!batchBytes || !batchSlab) return prev;
        slabIdx ^= 1;
        inflightBytes += batchBytes;
        const run = prev.then(async () => {
          try {
            if (writeErr || !this.fh) return;
            let len = batchBytes;
            if (seg.end !== -1) {
              const room = seg.end - seg.pos + 1;
              if (room <= 0) return;
              if (len > room) len = room;
            }
            if (!len) return;
            seg.inflight = len;
            try {
              await writeAll(this.fh, [batchSlab.subarray(0, len)], seg.pos);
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
            this._maybeCheckMidTransferSpace(kept);
            attempts = 0;
            if (this.retryState) this.retryState = null;
          } catch (err) {
            writeErr = err;
            curRes?.destroy();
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
        reqAbort = new AbortController();
        onParentAbort = () => reqAbort?.abort(new Error('aborted'));
        signal.addEventListener('abort', onParentAbort, { once: true });
        if (meta) {
          meta.reqAbort = reqAbort;
          meta.stallAborted = false;
          meta.lastDataAt = this._now();
          meta.startedAt = this._now();
        }

        if (!res && meta?.tailWinnerRes && meta.tailWinnerStart === seg.pos) {
          res = meta.tailWinnerRes;
          reqEnd = meta.tailWinnerEnd;
          meta.tailWinnerRes = null;
          curRes = res;
        } else if (!res) {
          reqEnd = r.resumable && seg.end >= 0 ? seg.end : -1;
          const extra = r.resumable ? { Range: reqEnd >= 0 ? `bytes=${seg.pos}-${reqEnd}` : `bytes=${seg.pos}-` } : {};
          const targetUrl = this._currentSourceUrl();
          const usingMirror = this._mirrorIndex > 0;
          // Only send If-Range on the primary origin (mirrors have different ETags; size check still protects integrity).
          const validator = !usingMirror ? ((r.etag && !r.etag.startsWith('W/') ? r.etag : '') || r.lastModified || '') : '';
          if (r.resumable && validator) extra['If-Range'] = validator;
          const reqOpts = {
            ...this._opts(reqAbort.signal),
            parallelSocket: r.resumable && (r.connections || 8) > 1,
            allowCompression: !r.resumable,
          };
          ({ res } = await request(targetUrl, reqOpts, extra));
          curRes = res;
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
        } else {
          // Reused probe response (segment 0): wire abort so stall watchdog can abort it too.
          curRes = res;
        }

        // Ensure stall watchdog or parent abort immediately wakes/destroys the active response stream.
        onResAbort = () => curRes?.destroy(new Error('Connection stalled'));
        if (reqAbort.signal.aborted) curRes.destroy(new Error('Connection stalled'));
        else reqAbort.signal.addEventListener('abort', onResAbort, { once: true });

        seg.retrying = false;

        // Pull-mode read loop ('readable' + res.read()): avoids per-chunk async-iterator Promises,
        // never drops buffered bytes when 'close' fires early on loopback/fast responses, handles
        // already-ended streams cleanly, and lets bounded responses reach 'end' for keep-alive reuse.
        await new Promise((resolveRead, rejectRead) => {
          let stopped = false;
          let waitingEof = false;
          let eofTimer = null;
          let pumping = false;
          let needPump = false;
          let streamEnded = !!res.readableEnded;
          let streamClosed = !!res.destroyed;
          let streamErr = res.errored || null;

          const finish = (err) => {
            if (stopped) return;
            stopped = true;
            if (eofTimer) clearTimeout(eofTimer);
            res.off('readable', onReadable);
            res.off('end', onEnd);
            res.off('error', onError);
            res.off('close', onClose);
            if (err) rejectRead(err);
            else resolveRead();
          };

          const handleChunk = async (chunk) => {
            if (stopped || waitingEof || signal.aborted) return;
            if (writeErr) throw writeErr;
            if (meta) {
              meta.lastDataAt = this._now();
              seg.stalled = false;
            }
            let buf = chunk;
            if (seg.end !== -1) {
              const room = seg.end - (seg.pos + inflightBytes + pendingBytes) + 1;
              if (room <= 0) {
                finish(null);
                return;
              }
              if (buf.length > room) buf = buf.subarray(0, room);
            }
            if (this.limiter.rate > 0) await this.limiter.take(buf.length, signal);
            if (this.ctx.globalLimiter && this.ctx.globalLimiter.rate > 0) {
              await this.ctx.globalLimiter.take(buf.length, signal, this.id);
            }
            if (writeErr) throw writeErr;
            if (signal.aborted || stopped || waitingEof) {
              finish(null);
              return;
            }
            if (seg.end !== -1) {
              const room = seg.end - (seg.pos + inflightBytes + pendingBytes) + 1;
              if (room <= 0) {
                finish(null);
                return;
              }
              if (buf.length > room) buf = buf.subarray(0, room);
            }
            let off = 0;
            while (off < buf.length) {
              if (stopped || signal.aborted) return;
              if (pendingBytes > 0 && pendingBytes >= bufLimit) {
                // Double-buffer: wait only for any prior disk write before swapping slabs.
                if (flushing) await flushing;
                if (writeErr) throw writeErr;
                if (stopped || signal.aborted) return;
                flush();
              }
              if (!activeSlab) {
                if (flushing) {
                  // Make sure the slab we are about to write into is not still owned by the prior write.
                  await flushing;
                  if (writeErr) throw writeErr;
                  if (stopped || signal.aborted) return;
                }
                activeSlab = ensureSlab(Math.min(bufLimit, buf.length - off));
                pendingSince = this._now();
              }
              const space = activeSlab.length - pendingBytes;
              const copyLen = Math.min(buf.length - off, space);
              buf.copy(activeSlab, pendingBytes, off, off + copyLen);
              pendingBytes += copyLen;
              off += copyLen;
              this.received += copyLen;
              if (meta) meta.bytes += copyLen;
              if (pendingBytes >= bufLimit && off < buf.length) {
                if (flushing) await flushing;
                if (writeErr) throw writeErr;
                if (stopped || signal.aborted) return;
                flush();
              }
            }
            if (stopped || signal.aborted) return;

            const doneSeg = seg.end !== -1 && seg.pos + inflightBytes + pendingBytes > seg.end;
            if (doneSeg) {
              await flush();
              if (writeErr) throw writeErr;
              if (stopped || signal.aborted) return;
              // If the server is sending a bounded response matching seg.end, let 'end' fire
              // naturally so Node's HTTP/1.1 Agent reuses the warm TLS socket.
              if (reqEnd >= 0 && reqEnd === seg.end && !res.complete && !res.readableEnded && !res.destroyed) {
                waitingEof = true;
                eofTimer = setTimeout(() => finish(null), 50);
                eofTimer.unref?.();
                // Drain trailing EOF without holding data.
                res.read();
                return;
              }
              finish(null);
              return;
            }
            if (pendingBytes >= bufLimit || this._now() - pendingSince >= WRITE_MAX_AGE_MS) {
              if (flushing) await flushing;
              if (writeErr) throw writeErr;
              if (stopped || signal.aborted) return;
              flush();
            } else {
              armIdle();
            }
          };

          const pump = async () => {
            if (pumping) {
              needPump = true;
              return;
            }
            pumping = true;
            try {
              do {
                needPump = false;
                while (!stopped && !waitingEof) {
                  const chunk = res.read();
                  if (chunk === null) break;
                  await handleChunk(chunk);
                }
                if (stopped) return;
                if (waitingEof) {
                  // Trigger EOF check once more; if 'end' already fired, finish immediately.
                  res.read();
                  if (streamEnded || res.readableEnded || res.complete || streamClosed || res.destroyed) {
                    finish(null);
                    return;
                  }
                  break;
                }
                if (streamErr) {
                  finish(streamErr);
                  return;
                }
                if (streamEnded || res.readableEnded || ((streamClosed || res.destroyed) && res.readableLength === 0)) {
                  finish(writeErr || null);
                  return;
                }
              } while (needPump && !stopped);
            } catch (err) {
              finish(err);
            } finally {
              pumping = false;
            }
          };

          const onReadable = () => pump();
          const onEnd = () => {
            streamEnded = true;
            pump();
          };
          const onError = (err) => {
            streamErr = err;
            pump();
          };
          const onClose = () => {
            streamClosed = true;
            pump();
          };

          res.on('readable', onReadable);
          res.once('end', onEnd);
          res.once('error', onError);
          res.once('close', onClose);
          pump();
        });

        clearReqAbort();
        await flush();
        if (writeErr) throw writeErr;
        // Reuse the warm keep-alive socket when a bounded response completed cleanly.
        if (reqEnd >= 0 && reqEnd === seg.end && (res.complete || res.readableEnded)) {
          res.resume();
        } else {
          res.destroy();
        }
        res = null;
        curRes = null;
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
        curRes = null;
        const fatalErr = writeErr || err;
        if (signal.aborted && !writeErr) throw err;
        if (fatalErr.code === 'ENOSPC' || fatalErr.code === 'EDQUOT') fatalErr.fatal = true; // a full disk will not fix itself
        // Automatic multi-mirror failover on HTTP 404/403/429/503 or transport errors when alternate mirrors exist.
        if (
          (fatalErr.fatal || fatalErr.statusCode === 429 || fatalErr.statusCode === 503 || attempts >= 2) &&
          fatalErr.code !== 'ENOSPC' &&
          fatalErr.code !== 'EDQUOT' &&
          this._advanceMirror()
        ) {
          fatalErr.fatal = false;
          this.emit('retry', this, new Error(`Switched to mirror ${this._currentSourceUrl()}`));
          continue;
        }
        if (fatalErr.fatal || ++attempts > maxRetries) throw fatalErr;
        // Fast-path: tail race winner already arrived, or first stall abort retries immediately without 1s penalty.
        if (meta?.tailWinnerRes && meta.tailWinnerStart === seg.pos) {
          attempts = Math.max(0, attempts - 1);
          continue;
        }
        const immediateStallRetry = meta?.stallAborted && attempts === 1 && !fatalErr.retryAfterMs;
        if (immediateStallRetry) continue;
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
