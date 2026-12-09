'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const { Download, PART_EXT } = require('./download');
const { MediaJob, mediaInfo, assertWebUrl, sweepCookieFiles, cleanupActiveCookieFilesSync } = require('./media');
const { Limiter } = require('./limiter');
const { writeAtomic, writeAtomicAsync, readJsonSafe } = require('./safefile');
const { probe, probeMeta, configureDns, filenameFromUrl, sanitizeFilename } = require('./http');
const { normalizeDohUrl, DohResolver } = require('./dns');
const dnsPromises = require('node:dns').promises;
const { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandBatch, extractUrls } = require('./rules');

// One import adds at most this many downloads, so a huge file cannot flood the list.
const MAX_IMPORT_URLS = 10000;

const ACTIVE = new Set(['connecting', 'downloading']);
const DAYS = [0, 1, 2, 3, 4, 5, 6];
const CHECKPOINT_MS = 5000;
const SECRET_TTL_MS = 30 * 60 * 1000; // scrub completed item logins from memory after 30 min
// Fields that grant access to an account: stored encrypted, never in the clear when a vault exists.
// A path whose last part is a file name with an extension, and pages that make
// files from their query (see findSameFile).
const FILE_PATH = /^https?:\/\/[^/]+\/(?:[^/]*\/)*[^/]+\.[a-z0-9]{1,8}$/i;
const DYNAMIC_PAGE = /\.(php|aspx?|jsp|cgi|pl|py|do|action|html?)$/i;
const SECRET_FIELDS = ['cookies', 'cookieList', 'auth', 'authorization'];
const CHECKPOINT_CONCURRENCY = 2;

let jsonWorker = null;
let jsonSeq = 0;
const jsonPending = new Map();
let jsonIdleTimer = null;

function retireJsonWorker() {
  clearTimeout(jsonIdleTimer);
  if (!jsonWorker || jsonPending.size) return;
  jsonIdleTimer = setTimeout(() => {
    if (!jsonPending.size && jsonWorker) {
      const worker = jsonWorker;
      jsonWorker = null;
      worker.terminate().catch(() => {});
    }
  }, 30000);
  jsonIdleTimer.unref?.();
}

function stringifyAsync(value) {
  if (Array.isArray(value) && value.length < 200) {
    return Promise.resolve(JSON.stringify(value));
  }
  if (!jsonWorker) {
    try {
      jsonWorker = new Worker(path.join(__dirname, 'json-worker.js'));
      jsonWorker.unref();
      jsonWorker.on('message', ({ id, text, error }) => {
        const pending = jsonPending.get(id);
        if (!pending) return;
        jsonPending.delete(id);
        if (error) pending.reject(new Error(error));
        else pending.resolve(text);
        retireJsonWorker();
      });
      jsonWorker.on('error', (err) => {
        for (const pending of jsonPending.values()) pending.reject(err);
        jsonPending.clear();
        jsonWorker = null;
      });
      jsonWorker.on('exit', () => (jsonWorker = null));
    } catch {
      return Promise.resolve(JSON.stringify(value));
    }
  }
  return new Promise((resolve, reject) => {
    clearTimeout(jsonIdleTimer);
    const id = ++jsonSeq;
    jsonPending.set(id, { resolve, reject });
    jsonWorker.postMessage({ id, value });
  }).catch(() => JSON.stringify(value));
}

async function runLimited(jobs, limit) {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
}
const pathKey = (dir, name) => {
  const p = path.resolve(path.join(dir, name));
  return process.platform === 'win32' ? p.toLowerCase() : p;
};

function nextScheduledStart(queue, now = new Date()) {
  const s = queue.schedule;
  if (!s?.enabled || !/^\d\d:\d\d$/.test(s.start || '')) return null;
  const [hour, minute] = s.start.split(':').map(Number);
  if (s.date) {
    const at = new Date(`${s.date}T${s.start}:00`);
    return Number.isFinite(+at) && at > now ? +at : null;
  }
  for (let add = 0; add < 8; add++) {
    const at = new Date(now);
    at.setDate(now.getDate() + add);
    at.setHours(hour, minute, 0, 0);
    if (at > now && (s.days || []).includes(at.getDay())) return +at;
  }
  return null;
}

function defaultSettings(downloadDir) {
  return {
    downloadDir,
    connections: 8,
    maxRetries: 8,
    timeoutSec: 30,
    dnsMode: 'cloudflare',
    dnsCustomUrl: '',
    speedLimiterOn: false,
    speedLimitKB: 512,
    clipboardMonitor: true,
    clipboardWatchVideos: true,
    clipboardBringToFront: false,
    captureExts: [
      ...new Set(DEFAULT_CATEGORIES.flatMap((c) => c.exts)),
    ],
    captureEnabled: true,
    captureMinSizeKB: 0,
    captureSkipSites: [],
    showAddDialog: true,
    startQueueOnLater: false,
    showCompleteNotice: true,
    preventSleep: true,
    closeToTray: true,
    launchOnStartup: true,
    theme: 'dark',
    density: 'comfortable',
    serverPort: 47831,
    mediaButton: true, // extension shows a download button on videos
    mediaUseCookies: false, // pass browser cookies to yt-dlp
    siteRules: [], // { site, queueId, quality }: how sends from a site are handled
    windowBounds: null,
    categories: structuredClone(DEFAULT_CATEGORIES),
    queues: [
      {
        id: 'main',
        name: 'Main download queue',
        concurrent: 2,
        retryFailed: true,
        onDone: 'none', // none | exit | shutdown | sleep
        schedule: { enabled: false, start: '02:00', stop: '', days: DAYS.slice(), date: '' },
      },
    ],
  };
}

class Manager extends EventEmitter {
  /**
   * vault: optional { encrypt(text) -> string|null, decrypt(text) -> string } for saved logins.
   * Without one, logins are saved as plain text (tests, development).
   */
  constructor({ dataDir, downloadDir, tools = null, vault = null, secretTtlMs = SECRET_TTL_MS }) {
    super();
    this.vault = vault;
    this.recovered = []; // damaged files found by load(), for the UI to report
    this._dirty = { list: true, settings: true };
    this._lastCheckpoint = 0;
    this._ckBusy = false;
    this._secretTtlMs = secretTtlMs;
    this._lastScrub = 0;
    this._flushing = null;
    this._reservedPaths = new Map(); // normalized path -> Set<id>
    this._itemPathKey = new Map(); // id -> normalized path
    this._byUrl = new Map(); // url -> Set<id>
    this._byQueue = new Map(); // queue id -> Set<id>
    this._itemIndex = new Map(); // id -> { url, queueId }
    this.tools = tools; // MediaTools, for yt-dlp jobs
    this.dataDir = dataDir;
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.listFile = path.join(dataDir, 'downloads.json');
    this.settings = defaultSettings(downloadDir);
    this.items = new Map(); // id -> Download
    this._active = new Set(); // running Download / MediaJob instances
    this._snapCache = new Map(); // id -> cached serialized record for completed items
    this._secretHolders = new Set(); // completed items that still hold in-memory secrets
    this.running = new Set(); // queue ids currently processing
    this._queueWorked = new Set(); // queues that started at least one file this run
    this.globalLimiter = new Limiter(0);
    this._saveTimer = null;
    this._scheduleKeys = {};
    this.legacyPairedBrowsers = []; // see load()
  }

  // ---------- persistence ----------

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    sweepCookieFiles();
    const isObject = (d) => d && typeof d === 'object' && !Array.isArray(d);
    const note = (what, r) => {
      if (r.source === 'main' || (r.source === 'none' && !r.quarantined)) return; // fine, or nothing saved yet
      this.recovered.push({
        file: what,
        restoredFromBackup: r.source === 'backup',
        keptAs: r.quarantined,
      });
    };

    const settings = readJsonSafe(this.settingsFile, isObject);
    note('settings.json', settings);
    if (settings.data) this.settings = { ...this.settings, ...settings.data };
    // Paired browsers moved to their own file (main/pairing.js fileStore): hand
    // an older list over once, and keep it out of the settings the window sees.
    this.legacyPairedBrowsers = Array.isArray(this.settings.pairedBrowsers) ? this.settings.pairedBrowsers : [];
    if ('pairedBrowsers' in this.settings) {
      delete this.settings.pairedBrowsers;
      this._dirty.settings = true;
    }

    const list = readJsonSafe(this.listFile, Array.isArray);
    note('downloads.json', list);
    let skipped = 0;
    for (const rec of list.data || []) {
      try {
        if (!rec || typeof rec !== 'object' || !rec.id) throw new Error('not a download record');
        this._unseal(rec);
        if (ACTIVE.has(rec.status)) rec.status = 'paused';
        this._attach(this._make(rec));
      } catch {
        skipped++; // one bad record must not hide the rest of the list
      }
    }
    if (skipped) this.recovered.push({ file: 'downloads.json', skippedRecords: skipped });

    this._applyLimiter();
    this._applyDns();
    this._timer = setInterval(() => this._tick(), 1000);
    this._schedTimer = setInterval(() => this._checkSchedule(), 15000);
  }

  // Cookies and logins are stored encrypted (when a vault is available), in one field.
  _seal(r) {
    const secret = {};
    for (const k of SECRET_FIELDS) if (r[k] && (!Array.isArray(r[k]) || r[k].length)) secret[k] = r[k];
    if (!this.vault || !Object.keys(secret).length) return r;
    for (const k of SECRET_FIELDS) delete r[k];
    const sealed = this.vault.encrypt(JSON.stringify(secret)); // null: cannot encrypt, so keep nothing
    if (sealed) r.secret = sealed;
    return r;
  }

  _unseal(rec) {
    const sealed = rec.secret;
    delete rec.secret;
    if (!sealed || !this.vault) return;
    try {
      const secret = JSON.parse(this.vault.decrypt(sealed));
      for (const k of SECRET_FIELDS) if (k in secret) rec[k] = secret[k];
    } catch {} // unreadable (another user or machine): the download just asks for a new login
  }

  _make(rec) {
    return rec.kind === 'media' ? new MediaJob(rec, this._ctx()) : new Download(rec, this._ctx());
  }

  _ctx() {
    return {
      tools: this.tools,
      useCookies: !!this.settings.mediaUseCookies,
      globalLimiter: this.globalLimiter,
      maxRetries: this.settings.maxRetries,
      timeout: this.settings.timeoutSec * 1000,
      // The server's name is known only after the first request: re-pick the
      // category (and its folder) unless the user chose them.
      onNamed: (r) => {
        if (!r.autoCategory) return;
        const cat = pickCategory(this.settings.categories, r.filename, r.finalUrl || r.url);
        r.category = cat.id;
        if (!r.dirLocked) r.dir = categoryDir(cat, this.settings.downloadDir);
      },
      isNameTaken: (dir, name, id) => {
        const set = this._reservedPaths.get(pathKey(dir, name));
        if (!set) return false;
        return set.size > 1 || !set.has(id);
      },
      reserveName: (_dir, _name, id) => {
        const d = this.items.get(id);
        if (d) this._syncPath(d);
      },
    };
  }

  _syncPath(d) {
    const prev = this._itemPathKey.get(d.id);
    const next = d.r.status !== 'completed' && d.r.dir && d.r.filename ? pathKey(d.r.dir, d.r.filename) : null;
    if (prev === next) return;
    if (prev) {
      const set = this._reservedPaths.get(prev);
      if (set) {
        set.delete(d.id);
        if (!set.size) this._reservedPaths.delete(prev);
      }
      this._itemPathKey.delete(d.id);
    }
    if (next) {
      let set = this._reservedPaths.get(next);
      if (!set) {
        set = new Set();
        this._reservedPaths.set(next, set);
      }
      set.add(d.id);
      this._itemPathKey.set(d.id, next);
    }
  }

  _unindexPath(id) {
    const prev = this._itemPathKey.get(id);
    if (!prev) return;
    const set = this._reservedPaths.get(prev);
    if (set) {
      set.delete(id);
      if (!set.size) this._reservedPaths.delete(prev);
    }
    this._itemPathKey.delete(id);
  }

  _syncIndexes(d) {
    const id = d.id;
    const prev = this._itemIndex.get(id);
    const next = { url: d.r.url || '', queueId: d.r.queueId || '' };
    const sync = (index, before, after) => {
      if (before === after) return;
      if (before) {
        const set = index.get(before);
        if (set) {
          set.delete(id);
          if (!set.size) index.delete(before);
        }
      }
      if (after) {
        let set = index.get(after);
        if (!set) index.set(after, (set = new Set()));
        set.add(id);
      }
    };
    sync(this._byUrl, prev?.url, next.url);
    sync(this._byQueue, prev?.queueId, next.queueId);
    this._itemIndex.set(id, next);
  }

  _unindexItem(id) {
    const prev = this._itemIndex.get(id);
    if (!prev) return;
    for (const [index, key] of [[this._byUrl, prev.url], [this._byQueue, prev.queueId]]) {
      const set = key && index.get(key);
      if (set) {
        set.delete(id);
        if (!set.size) index.delete(key);
      }
    }
    this._itemIndex.delete(id);
  }

  _snapshotList() {
    return [...this.items.values()].map((d) => {
      if (d.r.status === 'completed') {
        const cached = this._snapCache.get(d.id);
        if (cached) return cached;
      }
      const r = { ...d.r };
      if (r.kind === 'media' && !this.settings.mediaUseCookies) delete r.cookieList;
      // A finished download has no use for a saved login; keep it in memory only.
      if (r.status === 'completed') {
        delete r.cookies;
        delete r.cookieList;
        delete r.auth;
        delete r.authorization;
      }
      // Only claim bytes that are known to be on disk (see Download.checkpoint).
      r.segments = d.savedSegments ? d.savedSegments() : (r.segments || []).map(({ start, end, pos }) => ({ start, end, pos }));
      if (r.status !== 'completed' && r.segments.length && r.size > 0) {
        r.downloaded = r.segments.reduce((n, s) => n + Math.max(0, s.pos - s.start), 0);
      }
      const sealed = this._seal(r);
      if (d.r.status === 'completed') this._snapCache.set(d.id, sealed);
      return sealed;
    });
  }

  _serializeList() {
    return JSON.stringify(this._snapshotList());
  }

  save() {
    this._dirty.list = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this.flushAsync().catch((err) => this.emit('save-error', err));
    }, 400);
  }

  /** Routine background save: writes compact JSON asynchronously without blocking the event loop. */
  flushAsync() {
    clearTimeout(this._saveTimer);
    const run = async () => {
      if (this._dirty.list) {
        const text = await stringifyAsync(this._snapshotList());
        this._dirty.list = false;
        try {
          await writeAtomicAsync(this.listFile, text, { backup: true });
        } catch (err) {
          this._dirty.list = true;
          throw err;
        }
      }
      if (this._dirty.settings) {
        const text = JSON.stringify(this.settings);
        this._dirty.settings = false;
        try {
          await writeAtomicAsync(this.settingsFile, text, { backup: true });
        } catch (err) {
          this._dirty.settings = true;
          throw err;
        }
      }
    };
    const next = (this._flushing || Promise.resolve()).catch(() => {}).then(run); // the previous flush already reported its error; this one must still run
    this._flushing = next.finally(() => {
      if (this._flushing === next) this._flushing = null;
    });
    return next;
  }

  /** Synchronous write (shutdown, power actions, tests). `all` rewrites both files. */
  flush(all = false) {
    clearTimeout(this._saveTimer);
    if (all) this._dirty = { list: true, settings: true };
    if (this._dirty.list) {
      writeAtomic(this.listFile, this._serializeList(), { backup: true });
      this._dirty.list = false;
    }
    if (this._dirty.settings) {
      writeAtomic(this.settingsFile, JSON.stringify(this.settings), { backup: true });
      this._dirty.settings = false;
    }
  }

  async shutdown() {
    clearInterval(this._timer);
    clearInterval(this._schedTimer);
    clearTimeout(this._saveTimer);
    const waits = [];
    for (const d of this.items.values()) {
      if (d.running) {
        waits.push(new Promise((r) => d.once('update', r)));
        d.pause();
      }
    }
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 3000))]);
    // Kill any lingering child process tree (yt-dlp/ffmpeg) and remove open cookie files before exit.
    for (const d of this.items.values()) if (d.killSync) d.killSync();
    cleanupActiveCookieFilesSync();
    if (this._flushing) await this._flushing.catch(() => {}); // already reported through save-error; flush(true) below retries synchronously
    this.flush(true); // downloads that did not stop in time still moved: save everything
  }

  // ---------- settings ----------

  updateSettings(patch) {
    const next = { ...this.settings, ...patch };
    if (next.dnsMode === 'custom') next.dnsCustomUrl = normalizeDohUrl(next.dnsCustomUrl);
    this.settings = next;
    this._applyLimiter();
    this._applyDns();
    this._dirty.settings = true;
    for (const d of this.items.values()) Object.assign(d.ctx, this._ctx());
    this.save();
    this.emit('settings', this.settings);
    for (const q of this.settings.queues) this._pump(q.id);
    return this.settings;
  }

  _applyLimiter() {
    const s = this.settings;
    this.globalLimiter.setRate(s.speedLimiterOn ? s.speedLimitKB * 1024 : 0);
  }

  _applyDns() {
    const s = this.settings;
    try {
      configureDns({ mode: s.dnsMode || 'system', customUrl: s.dnsCustomUrl || '' });
    } catch {
      configureDns({ mode: 'system', customUrl: '' });
    }
  }

  // ---------- list ----------

  _syncActive(d) {
    if (d.running) this._active.add(d);
    else this._active.delete(d);
  }

  hasActive() {
    for (const d of this._active) {
      if (d.running) return true;
      this._active.delete(d);
    }
    return false;
  }

  _syncSecretHolder(d) {
    if (SECRET_FIELDS.some((k) => d.r[k])) this._secretHolders.add(d);
    else this._secretHolders.delete(d);
  }

  _attach(d) {
    this.items.set(d.id, d);
    this._syncPath(d);
    this._syncIndexes(d);
    this._syncActive(d);
    this._syncSecretHolder(d);
    d.on('update', () => {
      this._snapCache.delete(d.id);
      this._syncPath(d);
      this._syncIndexes(d);
      this._syncActive(d);
      this._syncSecretHolder(d);
      this.save();
      this.emit('item', this.view(d));
    });
    d.on('retry', () => {
      this.emit('item', this.view(d));
    });
    d.on('done', () => {
      this._syncActive(d);
      this.emit('completed', this.view(d));
      if (d.r.queueId) this._pump(d.r.queueId);
    });
    d.on('failed', () => {
      this._syncActive(d);
      if (d.r.queueId) this._pump(d.r.queueId);
    });
    return d;
  }

  view(d) {
    const r = d.r;
    return {
      id: r.id,
      kind: r.kind || 'file',
      format: r.formatLabel || '',
      site: r.site || '',
      url: r.url,
      filename: r.filename,
      dir: r.dir,
      size: r.size,
      downloaded: r.downloaded,
      status: r.status,
      phase: r.phase || '',
      error: r.error,
      retry: d.retryState ? { ...d.retryState } : null,
      resumable: r.resumable,
      category: r.category,
      queueId: r.queueId,
      queueOrder: r.queueOrder ?? r.addedAt,
      description: r.description,
      priority: r.priority || 0,
      referer: r.referer,
      sourcePage: r.sourcePage || '',
      addedAt: r.addedAt,
      completedAt: r.completedAt,
      lastTry: r.lastTry,
      connections: r.connections,
      activeConnections: d.workers.size,
      speedLimit: r.speedLimit || 0,
      speed: Math.round(d.speed),
      segments:
        r.status === 'completed' || !r.segments?.length
          ? []
          : r.segments.map(({ start, end, pos, active }) => ({ start, end, pos, active: !!active })),
    };
  }

  list() {
    return [...this.items.values()].map((d) => this.view(d));
  }

  get(id) {
    const d = this.items.get(id);
    if (!d) throw new Error(`No download with id ${id}`);
    return d;
  }

  findByUrl(url) {
    return [...(this._byUrl.get(url) || [])].map((id) => this.items.get(id)).filter(Boolean).map((d) => this.view(d));
  }

  /**
   * Downloads of the same file: the same address, or the same file path with a
   * different query. Signed CDN links (S3, CloudFront, Google) carry a new
   * token every time, so the exact address never matches twice. Only for paths
   * that end in a file name (`/x/setup.zip`, not `/download.php`, where the
   * query names the file), and never when both sizes are known and differ.
   */
  findSameFile(url, size = 0) {
    const exact = this.findByUrl(url);
    if (exact.length) return exact;
    const base = String(url).split(/[?#]/)[0];
    if (base === url || !FILE_PATH.test(base) || DYNAMIC_PAGE.test(base)) return [];
    const out = [];
    for (const [u, ids] of this._byUrl) {
      if (u.split(/[?#]/)[0] !== base) continue;
      for (const id of ids) {
        const d = this.items.get(id);
        if (!d) continue;
        const v = this.view(d);
        if (size > 0 && v.size > 0 && v.size !== size) continue;
        out.push(v);
      }
    }
    return out;
  }

  _tick() {
    if (this._active.size) {
      const progress = [];
      for (const d of [...this._active]) {
        if (!d.running) {
          this._active.delete(d);
          continue;
        }
        d.sampleSpeed();
        progress.push(this.view(d));
      }
      if (progress.length) {
        this.emit('progress', progress);
        this._checkpoint();
      }
    }
    const now = Date.now();
    if (now - this._lastScrub >= 60000) {
      this._lastScrub = now;
      this.scrubExpiredSecrets(now);
    }
  }

  /** Drop cookies and auth from completed items once their same-session redownload grace period expires. */
  scrubExpiredSecrets(now = Date.now()) {
    for (const d of [...this._secretHolders]) {
      if (!SECRET_FIELDS.some((k) => d.r[k])) {
        this._secretHolders.delete(d);
        continue;
      }
      if (d.r.status !== 'completed') continue;
      if (!d.r.completedAt || now - d.r.completedAt < this._secretTtlMs) continue;
      for (const k of SECRET_FIELDS) delete d.r[k];
      this._secretHolders.delete(d);
    }
  }

  // Every few seconds: fsync running downloads, then save the list so a crash or
  // power cut resumes from here and not from where the download last changed state.
  _checkpoint() {
    const now = Date.now();
    if (this._ckBusy || now - this._lastCheckpoint < CHECKPOINT_MS) return;
    this._ckBusy = true;
    this._lastCheckpoint = now;
    const jobs = [...this._active].filter((d) => d.running && d.checkpoint).map((d) => () => d.checkpoint());
    runLimited(jobs, CHECKPOINT_CONCURRENCY)
      .then(() => this.save())
      .catch(() => {}) // a failed checkpoint only costs resume precision; the next one retries
      .finally(() => (this._ckBusy = false));
  }

  // ---------- adding ----------

  async probe(url, extra = {}) {
    const p = await probeMeta(url, { ...extra, timeout: this.settings.timeoutSec * 1000 });
    const cat = pickCategory(this.settings.categories, p.filename, p.finalUrl);
    const matches = this.findByUrl(url);
    return {
      url,
      finalUrl: p.finalUrl,
      filename: p.filename,
      size: p.size,
      resumable: p.resumable,
      mime: p.mime,
      category: cat.id,
      dir: categoryDir(cat, this.settings.downloadDir),
      duplicates: matches.length,
      duplicateItems: matches.slice(0, 5).map(({ id, filename, status, downloaded, size }) => ({ id, filename, status, downloaded, size })),
    };
  }

  async diskSpace(dir) {
    if (typeof fsp.statfs !== 'function') return null;
    let cur = path.resolve(dir || this.settings.downloadDir);
    for (let i = 0; i < 8; i++) {
      try {
        const s = await fsp.statfs(cur);
        const free = Number(s.bavail) * Number(s.bsize);
        const total = Number(s.blocks) * Number(s.bsize);
        if (Number.isFinite(free)) return { free, total: Number.isFinite(total) ? total : 0, path: cur };
        return null;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return null;
        cur = parent;
      }
    }
    return null;
  }

  async hashFile(id, algorithm = 'sha256') {
    const algo = String(algorithm || 'sha256').toLowerCase();
    if (!['sha256', 'md5', 'sha1', 'sha512'].includes(algo)) throw new Error(`Unsupported hash algorithm: ${algorithm}`);
    const d = this.get(id);
    const filePath = d.finalPath();
    if (!(await fsp.access(filePath).then(() => true, () => false))) {
      throw new Error('File not found on disk');
    }
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash(algo);
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve({ algorithm: algo, hex: hash.digest('hex') }));
    });
  }

  /**
   * input: { url, filename?, dir?, category?, queueId?, start?: 'now'|'later'|'none',
   *          referer?, cookies?, userAgent?, description?, connections?, auth? }
   */
  add(input, { quiet = false } = {}) {
    const url = String(input.url || '').trim();
    new URL(url); // throws on garbage
    const guessName = sanitizeFilename(input.filename || filenameFromUrl(url) || 'download');
    const cats = this.settings.categories;
    const cat = cats.find((c) => c.id === input.category) || pickCategory(cats, guessName, url);
    const rec = {
      id: crypto.randomUUID(),
      url,
      filename: guessName,
      filenameLocked: !!input.filename,
      dir: input.dir || categoryDir(cat, this.settings.downloadDir),
      category: cat.id,
      autoCategory: !input.category,
      dirLocked: !!input.dir,
      queueId: input.queueId || (input.start === 'later' ? 'main' : null),
      referer: input.referer || '',
      cookies: input.cookies || '',
      userAgent: input.userAgent || '',
      auth: input.auth || null,
      authorization: input.authorization || '',
      sourcePage: input.sourcePage || '',
      description: input.description || '',
      priority: Math.max(-1, Math.min(1, +input.priority || 0)),
      connections: input.connections || this.settings.connections,
      speedLimit: 0,
      size: input.size > 0 ? input.size : -1,
      downloaded: 0,
      resumable: false,
      segments: [],
      status: 'paused',
      addedAt: Date.now(),
    };
    const d = this._attach(new Download(rec, this._ctx()));
    const v = this.view(d);
    if (!quiet) {
      this.save();
      this.emit('added', v);
      if (input.start === 'now') d.start();
      else if (rec.queueId) this._pump(rec.queueId);
    }
    return v;
  }

  // ---------- video pages and streams (yt-dlp) ----------

  async mediaInfo(input) {
    if (!this.tools) throw new Error('Video downloads are not available');
    return mediaInfo(this.tools, { ...input, cookieList: this.settings.mediaUseCookies ? input.cookieList : null });
  }

  /**
   * input: { url, title, format, formatLabel, estimate, audioOnly, videoId, site, dir?, queueId?,
   *          start?, referer?, userAgent?, cookieList? }
   */
  addMedia(input) {
    const url = assertWebUrl(input.url);
    const cats = this.settings.categories;
    const cat = cats.find((c) => c.id === (input.audioOnly ? 'music' : 'video')) || cats[0];
    const rec = {
      id: crypto.randomUUID(),
      kind: 'media',
      url,
      // Placeholder until yt-dlp reports the real file name.
      filename: sanitizeFilename(input.title || 'video') + (input.audioOnly ? '.m4a' : '.mp4'),
      title: String(input.title || '').trim(),
      dir: input.dir || categoryDir(cat, this.settings.downloadDir),
      category: cat.id,
      queueId: input.queueId || (input.start === 'later' ? 'main' : null),
      referer: input.referer || '',
      sourcePage: input.sourcePage || '',
      userAgent: input.userAgent || '',
      cookieList: this.settings.mediaUseCookies ? input.cookieList || null : null,
      description: input.description || '',
      priority: Math.max(-1, Math.min(1, +input.priority || 0)),
      format: input.format || 'bv*+ba/b',
      formatLabel: input.formatLabel || '',
      audioOnly: !!input.audioOnly,
      videoId: input.videoId || '',
      site: input.site || '',
      impersonate: !!input.impersonate,
      estimate: input.estimate > 0 ? input.estimate : 0,
      connections: Math.min(8, this.settings.connections),
      speedLimit: 0,
      size: input.estimate > 0 ? input.estimate : -1,
      downloaded: 0,
      resumable: true,
      segments: [],
      status: 'paused',
      addedAt: Date.now(),
    };
    const d = this._attach(this._make(rec));
    this.save();
    this.emit('added', this.view(d));
    if (input.start === 'now') d.start();
    else if (rec.queueId) this._pump(rec.queueId);
    return this.view(d);
  }

  addItems(inputs = []) {
    const views = [];
    const queues = new Set();
    for (const input of inputs) {
      try {
        const v = this.add(input, { quiet: true });
        views.push({ v, start: input.start });
      } catch {} // unusable entry (bad URL): skip it and import the rest
    }
    if (!views.length) return [];
    const list = views.map((x) => x.v);
    this.save();
    this.emit('added-many', list);
    for (const { v, start } of views) {
      const d = this.items.get(v.id);
      if (!d) continue;
      if (start === 'now') d.start();
      else if (d.r.queueId) queues.add(d.r.queueId);
    }
    for (const q of queues) this._pump(q);
    return list;
  }

  addMany(urls, common = {}) {
    return this.addItems(urls.map((url) => ({ ...common, url })));
  }

  addBatch(spec, common = {}) {
    return this.addMany(expandBatch(spec), { start: 'later', ...common });
  }

  importText(text, common = {}) {
    const urls = extractUrls(text);
    if (urls.length > MAX_IMPORT_URLS) {
      throw new Error(`The list has ${urls.length} addresses; import at most ${MAX_IMPORT_URLS} at a time`);
    }
    return this.addMany(urls, { start: 'later', ...common });
  }

  exportText(ids) {
    const pick = ids?.length ? ids.map((id) => this.get(id)) : [...this.items.values()];
    return pick.map((d) => d.r.url).join('\r\n') + '\r\n';
  }

  // ---------- controls ----------

  start(id) {
    const d = this.get(id);
    if (d.r.status === 'completed') return;
    d.start();
  }

  pause(id) {
    this.get(id).pause();
  }

  pauseAll() {
    for (const q of [...this.running]) this.stopQueue(q);
    for (const d of [...this._active]) d.pause();
  }

  /**
   * Point a failed or paused download at a fresh address for the same file (an
   * expired CDN link picked up again from its page), keeping what is on disk.
   */
  refreshAddress(id, { url, cookies, referer, userAgent, authorization } = {}) {
    const d = this.get(id);
    if (d.r.kind === 'media') throw new Error('Video downloads look up their address again by themselves');
    if (d.r.status === 'completed') throw new Error('Already complete');
    const next = assertWebUrl(url);
    if (d.running) d.pause();
    // finalUrl is where the old address redirected to; the engine prefers it, so
    // keeping it would go on asking for the expired link.
    Object.assign(d.r, { url: next, finalUrl: '', error: null });
    if (cookies !== undefined) d.r.cookies = cookies;
    if (authorization !== undefined) d.r.authorization = authorization;
    if (referer) d.r.referer = referer;
    if (userAgent) d.r.userAgent = userAgent;
    this._syncIndexes(d);
    this._syncSecretHolder(d);
    this.save();
    this.emit('item', this.view(d));
    // pause() settles on the next tick; start once it has.
    setTimeout(() => d.r.status !== 'completed' && !d.running && d.start(), 50);
    return this.view(d);
  }

  async redownload(id) {
    const d = this.get(id);
    if (d.running) {
      const stopped = new Promise((r) => d.once('update', r));
      d.pause();
      await Promise.race([stopped, new Promise((r) => setTimeout(r, 3000))]);
    }
    if (d.r.kind === 'media') {
      await d.cleanup();
      if (d.r.filePath) await fsp.rm(d.r.filePath, { force: true }).catch(() => {});
      d.r.filePath = null;
    } else {
      await fsp.rm(d.finalPath(), { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      await fsp.rm(d.partPath(), { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
    Object.assign(d.r, { status: 'paused', phase: '', segments: [], downloaded: 0, completedAt: null, error: null });
    d.r.filenameReserved = false;
    d.start();
  }

  async testDns({ mode, customUrl } = {}, hostname = 'example.com') {
    const start = Date.now();
    const m = String(mode || this.settings.dnsMode || 'system').trim().toLowerCase();
    if (m === 'system') {
      const list = await dnsPromises.lookup(hostname, { all: true });
      return { ok: true, mode: 'system', latencyMs: Date.now() - start, addresses: list.map((x) => x.address).slice(0, 4) };
    }
    const url = m === 'custom' ? normalizeDohUrl(customUrl || this.settings.dnsCustomUrl) : '';
    const resolver = new DohResolver({ mode: m, customUrl: url, timeout: 5000 });
    const records = await resolver.resolve(hostname, 0);
    return { ok: true, mode: m, latencyMs: Date.now() - start, addresses: records.map((r) => r.address).slice(0, 4) };
  }

  async remove(ids, { deleteFiles = false } = {}) {
    const removed = [];
    const undoRecords = [];
    for (const id of ids) {
      const d = this.items.get(id);
      if (!d) continue;
      if (d.running) {
        const stopped = new Promise((r) => d.once('update', r));
        d.pause();
        await Promise.race([stopped, new Promise((r) => setTimeout(r, 2000))]);
      }
      const canUndo = !deleteFiles && (d.r.status === 'completed' || d.r.downloaded === 0);
      if (canUndo) {
        const copy = structuredClone(d.r);
        for (const k of SECRET_FIELDS) delete copy[k];
        undoRecords.push(copy);
      }
      if (d.r.status !== 'completed') {
        if (d.r.kind === 'media') await d.cleanup();
        // Windows may still hold the handle for a moment after a stop.
        else await fsp.rm(d.partPath(), { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      }
      else if (deleteFiles) await fsp.rm(d.finalPath(), { force: true }).catch(() => {});
      d.removeAllListeners();
      for (const k of SECRET_FIELDS) delete d.r[k];
      this._unindexPath(id);
      this._unindexItem(id);
      this._active.delete(d);
      this._secretHolders.delete(d);
      this._snapCache.delete(id);
      this.items.delete(id);
      removed.push(id);
    }
    if (!removed.length) return [];
    if (removed.length === 1) this.emit('removed', removed[0]);
    else this.emit('removed-many', removed);
    this.save();
    return undoRecords;
  }

  restoreRecords(records = []) {
    const views = [];
    for (const raw of records) {
      if (!raw || typeof raw !== 'object' || !raw.id || this.items.has(raw.id)) continue;
      const rec = structuredClone(raw);
      if (ACTIVE.has(rec.status)) rec.status = 'paused';
      const d = this._attach(this._make(rec));
      views.push(this.view(d));
    }
    if (!views.length) return [];
    this.save();
    this.emit('added-many', views);
    return views;
  }

  removeCompleted() {
    const ids = [...this.items.values()].filter((d) => d.r.status === 'completed').map((d) => d.id);
    return this.remove(ids);
  }

  _applyPatch(d, patch) {
    const allowed = ['description', 'queueId', 'referer', 'connections', 'priority', 'category'];
    for (const k of allowed) if (k in patch) d.r[k] = patch[k];
    if ('url' in patch && patch.url) {
      const nextUrl = String(patch.url).trim();
      new URL(nextUrl);
      if (nextUrl !== d.r.url) {
        d.r.url = nextUrl;
        // Clear cached redirect so resuming uses the updated address (e.g. refreshed signed link).
        d.r.finalUrl = '';
        if (d.r.status === 'error') d.r.error = null;
      }
    }
    if ('category' in patch && patch.category) d.r.autoCategory = false;
    if (!d.running && d.r.status !== 'completed') {
      if ('filename' in patch && String(patch.filename || '').trim()) {
        const nextName = sanitizeFilename(patch.filename);
        if (nextName !== d.r.filename && d.r.downloaded === 0) {
          d.r.filename = nextName;
          d.r.filenameLocked = true;
          d.r.filenameReserved = false;
        }
      }
      if ('dir' in patch && String(patch.dir || '').trim() && d.r.downloaded === 0) {
        d.r.dir = String(patch.dir).trim();
        d.r.dirLocked = true;
      }
    }
    if ('priority' in patch) d.r.priority = Math.max(-1, Math.min(1, +patch.priority || 0));
    if ('speedLimitKB' in patch) d.setSpeedLimit(Math.max(0, patch.speedLimitKB) * 1024);
    this._snapCache.delete(d.id);
    this._syncPath(d);
    this._syncIndexes(d);
  }

  setItem(id, patch) {
    const d = this.get(id);
    this._applyPatch(d, patch);
    this.save();
    this.emit('item', this.view(d));
    if (d.r.queueId) this._pump(d.r.queueId);
    return this.view(d);
  }

  updateWindowBounds(bounds) {
    this.settings.windowBounds = bounds;
    this._dirty.settings = true;
    this.save();
  }

  setItems(ids, patch) {
    const views = [];
    const affectedQueues = new Set();
    for (const id of new Set(ids || [])) {
      const d = this.items.get(id);
      if (!d) continue;
      if (d.r.queueId) affectedQueues.add(d.r.queueId);
      this._applyPatch(d, patch);
      if (d.r.queueId) affectedQueues.add(d.r.queueId);
      views.push(this.view(d));
    }
    if (!views.length) return views;
    this.save();
    this.emit('items', views);
    for (const qid of affectedQueues) this._pump(qid);
    return views;
  }

  // ---------- queues ----------

  queue(id) {
    return this.settings.queues.find((q) => q.id === id);
  }

  saveQueue(q) {
    const queues = this.settings.queues.slice();
    const i = queues.findIndex((x) => x.id === q.id);
    const merged = {
      id: q.id || crypto.randomUUID(),
      name: q.name || 'Queue',
      concurrent: Math.max(1, Math.min(16, +q.concurrent || 1)),
      retryFailed: !!q.retryFailed,
      onDone: q.onDone || 'none',
      schedule: { enabled: false, start: '', stop: '', days: DAYS.slice(), date: '', ...(q.schedule || {}) },
    };
    if (i >= 0) queues[i] = merged;
    else queues.push(merged);
    this.updateSettings({ queues });
    return merged;
  }

  deleteQueue(id) {
    if (id === 'main') throw new Error('The main queue cannot be deleted');
    this.stopQueue(id);
    for (const d of this.items.values()) {
      if (d.r.queueId !== id) continue;
      d.r.queueId = 'main';
      this._syncIndexes(d);
    }
    this.updateSettings({ queues: this.settings.queues.filter((q) => q.id !== id) });
  }

  queueStatus() {
    return this.settings.queues.map((q) => {
      const members = [...(this._byQueue.get(q.id) || [])].map((id) => this.items.get(id)).filter(Boolean);
      let completed = 0;
      let failed = 0;
      let active = 0;
      let speed = 0;
      let remaining = 0;
      for (const d of members) {
        if (d.r.status === 'completed') completed++;
        if (d.r.status === 'error') failed++;
        if (d.running) {
          active++;
          speed += d.speed || 0;
        }
        if (d.r.size > 0) remaining += Math.max(0, d.r.size - d.r.downloaded);
      }
      return {
        ...q,
        running: this.running.has(q.id),
        nextRun: nextScheduledStart(q),
        stats: { total: members.length, completed, failed, active, speed: Math.round(speed), eta: speed > 0 ? remaining / speed : null },
      };
    });
  }

  startQueue(id) {
    if (!this.queue(id)) throw new Error('Unknown queue');
    this.running.add(id);
    this.emit('queues', this.queueStatus());
    this._pump(id);
  }

  stopQueue(id) {
    this._queueWorked.delete(id);
    if (!this.running.delete(id)) return;
    for (const itemId of this._byQueue.get(id) || []) {
      const d = this.items.get(itemId);
      if (d?.running) d.pause();
    }
    this.emit('queues', this.queueStatus());
  }

  finishCurrentQueueItems(id) {
    if (!this.running.delete(id)) return;
    this._queueWorked.delete(id);
    this.emit('queues', this.queueStatus());
  }

  _queueMembers(id) {
    return [...(this._byQueue.get(id) || [])]
      .map((itemId) => this.items.get(itemId))
      .filter(Boolean)
      .sort((a, b) => (b.r.priority || 0) - (a.r.priority || 0) || (a.r.queueOrder ?? a.r.addedAt) - (b.r.queueOrder ?? b.r.addedAt));
  }

  reorderQueue(queueId, id, direction) {
    const members = this._queueMembers(queueId).filter((d) => d.r.status !== 'completed');
    const idx = members.findIndex((d) => d.id === id);
    if (idx < 0) return [];
    const [target] = members.splice(idx, 1);
    const nextIdx = direction === 'top' ? 0 : direction === 'up' ? Math.max(0, idx - 1) : direction === 'down' ? Math.min(members.length, idx + 1) : idx;
    // Match destination neighbor's priority tier when crossing priorities so the move always takes effect.
    const neighbor = members[Math.min(nextIdx, members.length - 1)];
    if (neighbor && (direction === 'top' || direction === 'up') && (neighbor.r.priority || 0) > (target.r.priority || 0)) {
      target.r.priority = neighbor.r.priority || 0;
    } else if (neighbor && direction === 'down' && (neighbor.r.priority || 0) < (target.r.priority || 0)) {
      target.r.priority = neighbor.r.priority || 0;
    }
    members.splice(nextIdx, 0, target);
    const views = [];
    for (let i = 0; i < members.length; i++) {
      members[i].r.queueOrder = i + 1;
      views.push(this.view(members[i]));
    }
    this.save();
    this.emit('items', views);
    return views;
  }

  startNext(id) {
    const candidates = this._queueMembers(id).filter((d) => !d.running && (d.r.status === 'paused' || d.r.status === 'error'));
    if (candidates[0]) candidates[0].start();
    return candidates[0] ? this.view(candidates[0]) : null;
  }

  _pump(id) {
    if (!this.running.has(id)) return;
    const q = this.queue(id);
    if (!q) return this.running.delete(id);
    const members = this._queueMembers(id);
    let active = members.filter((d) => d.running).length;
    const waiting = members.filter(
      (d) => !d.running && (d.r.status === 'paused' || (q.retryFailed && d.r.status === 'error' && !d._queueTried))
    );
    for (const d of waiting) {
      if (active >= q.concurrent) break;
      if (d.r.status === 'error') d._queueTried = true; // one retry per queue run
      d.start();
      active++;
      this._queueWorked.add(id);
    }
    if (active === 0) {
      this.running.delete(id);
      for (const d of members) delete d._queueTried;
      this.emit('queues', this.queueStatus());
      // Only fire completion actions (exit/shutdown) if the run actually downloaded something.
      if (this._queueWorked.delete(id)) this.emit('queue-done', q);
    }
  }

  _checkSchedule() {
    const now = new Date();
    const hhmm = now.toTimeString().slice(0, 5);
    const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    for (const q of this.settings.queues) {
      const s = q.schedule;
      if (!s?.enabled) continue;
      if (s.date ? s.date !== ymd : !s.days.includes(now.getDay())) continue;
      const key = `${ymd} ${hhmm}`;
      if (s.start === hhmm && this._scheduleKeys[q.id + ':start'] !== key) {
        this._scheduleKeys[q.id + ':start'] = key;
        this.startQueue(q.id);
      }
      if (s.stop === hhmm && this._scheduleKeys[q.id + ':stop'] !== key) {
        this._scheduleKeys[q.id + ':stop'] = key;
        this.stopQueue(q.id);
      }
    }
  }
}

module.exports = { MAX_IMPORT_URLS, Manager, PART_EXT, defaultSettings };
