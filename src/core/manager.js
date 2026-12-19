'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, exec } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const { Download, PART_EXT } = require('./download');
const { MediaJob, mediaInfo, assertWebUrl, sweepCookieFiles, cleanupActiveCookieFilesSync } = require('./media');
const { Limiter } = require('./limiter');
const { writeAtomic, writeAtomicAsync, readJsonSafe } = require('./safefile');
const { probe, probeMeta, configureDns, configureHttp, getProxyUrlFor, filenameFromUrl, sanitizeFilename } = require('./http');
const { normalizeProxyConfig } = require('./proxy');
const { parseStructuredImport, parseChecksumSidecar } = require('./importers');
const { normalizeDohUrl, DohResolver } = require('./dns');
const dnsPromises = require('node:dns').promises;
const { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandBatch, matchRoutingRules, extractUrls, wildcardMatch } = require('./rules');
const { normalizeSiteProfile, parseExpectedChecksum } = require('../shared/bridge-contract');

// One import adds at most this many downloads, so a huge file cannot flood the list.
const MAX_IMPORT_URLS = 10000;

const ACTIVE = new Set(['connecting', 'downloading']);
const DAYS = [0, 1, 2, 3, 4, 5, 6];
const CHECKPOINT_MS = 10000;
const STATS_FLUSH_MS = 60000;
const SECRET_TTL_MS = 30 * 60 * 1000; // scrub completed item logins from memory after 30 min
// Fields that grant access to an account: stored encrypted, never in the clear when a vault exists.
// A path whose last part is a file name with an extension, and pages that make
// files from their query (see findSameFile).
const FILE_PATH = /^https?:\/\/[^/]+\/(?:[^/]*\/)*[^/]+\.[a-z0-9]{1,8}$/i;
const DYNAMIC_PAGE = /\.(php|aspx?|jsp|cgi|pl|py|do|action|html?)$/i;
const SECRET_FIELDS = ['cookies', 'cookieList', 'auth', 'authorization'];
const CHECKPOINT_CONCURRENCY = 2;
const HOST_CAP_TTL_MS = 30 * 60 * 1000;
const HOST_CAP_RECOVER_STEP_MS = 5 * 60 * 1000;
const TRANSIENT_NET_ERR = /\b(ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE)\b|Connection timed out|Connection closed early|socket hang up|Could not resolve|Connection stalled/i;
const ARCHIVE_RE = /\.(zip|tar|tgz|tar\.gz|tar\.bz2|tar\.xz|tar\.zst|7z|rar|zst)$/i;
const SEVENZ_RE = /\.(7z|rar|zst|tar\.zst)$/i;
const MULTIPART_LATER_RE = /(\.part(0*[2-9]|[1-9]\d+)\.rar|\.7z\.(00[2-9]|0[1-9]\d|[1-9]\d\d)|\.zip\.(00[2-9]|0[1-9]\d|[1-9]\d\d)|\.r\d\d)$/i;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function normalizeExpectedHash(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const clean = input.trim().toLowerCase().replace(/\s+/g, '');
    if (!/^[0-9a-f]+$/.test(clean)) return null;
    if (clean.length === 64) return { algorithm: 'sha256', hex: clean };
    if (clean.length === 32) return { algorithm: 'md5', hex: clean };
    if (clean.length === 40) return { algorithm: 'sha1', hex: clean };
    if (clean.length === 128) return { algorithm: 'sha512', hex: clean };
    return null;
  }
  if (typeof input === 'object' && input.hex && input.algorithm) {
    const algo = String(input.algorithm).toLowerCase();
    const hex = String(input.hex).trim().toLowerCase();
    if (['sha256', 'md5', 'sha1', 'sha512'].includes(algo) && /^[0-9a-f]+$/.test(hex)) {
      return { algorithm: algo, hex };
    }
  }
  return null;
}

function isSafeArchiveEntry(entry) {
  const clean = String(entry || '').trim().replace(/\\/g, '/');
  if (!clean) return true;
  if (clean.startsWith('/') || /^[a-z]:/i.test(clean)) return false;
  const parts = clean.split('/');
  return !parts.includes('..');
}

function findExternalBin(candidates) {
  const probeBin = process.platform === 'win32' ? 'where' : 'which';
  return new Promise((resolve) => {
    let idx = 0;
    const next = () => {
      if (idx >= candidates.length) return resolve(null);
      const cand = candidates[idx++];
      if (path.isAbsolute(cand)) {
        return fsp.access(cand).then(() => resolve(cand), next);
      }
      execFile(probeBin, [cand], { timeout: 3000, windowsHide: true }, (err, out) => {
        if (!err && out) {
          const first = String(out).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
          if (first) return resolve(first);
        }
        next();
      });
    };
    next();
  });
}

async function extractWith7z(bin, filePath, targetDir, password = '') {
  const listArgs = ['l', '-slt', filePath];
  if (password) listArgs.push(`-p${password}`);
  const stdout = await new Promise((resolve, reject) => {
    execFile(bin, listArgs, { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) =>
      err ? reject(new Error(`Could not inspect archive: ${err.message}`)) : resolve(String(out || ''))
    );
  });
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^Path\s*=\s*(.+)$/i.exec(line.trim());
    if (m && !isSafeArchiveEntry(m[1])) {
      throw new Error(`Refused to extract archive with unsafe path: ${m[1]}`);
    }
  }
  await fsp.mkdir(targetDir, { recursive: true });
  const extArgs = ['x', '-y', `-o${targetDir}`, filePath];
  if (password) extArgs.push(`-p${password}`);
  await new Promise((resolve, reject) => {
    execFile(bin, extArgs, { timeout: 300000, windowsHide: true }, (err) =>
      err ? reject(new Error(`Extraction failed: ${err.message}`)) : resolve()
    );
  });
  return targetDir;
}

async function extractArchiveSafe(filePath, targetDir, { password = '' } = {}) {
  if (SEVENZ_RE.test(filePath) || password) {
    const bin7z = await findExternalBin(
      process.platform === 'win32'
        ? ['7z', 'C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe']
        : ['7z', '7za', '7zz']
    );
    if (bin7z) return await extractWith7z(bin7z, filePath, targetDir, password);
    if (/\.rar$/i.test(filePath)) {
      const unrar = await findExternalBin(['unrar']);
      if (unrar) {
        const listOut = await new Promise((resolve, reject) => {
          execFile(unrar, ['lb', ...(password ? [`-p${password}`] : ['-p-']), filePath], { timeout: 60000, windowsHide: true }, (e, out) =>
            e ? reject(new Error(`Could not inspect RAR archive: ${e.message}`)) : resolve(String(out || ''))
          );
        });
        for (const entry of listOut.split(/\r?\n/).filter(Boolean)) {
          if (!isSafeArchiveEntry(entry)) throw new Error(`Refused to extract archive with unsafe path: ${entry}`);
        }
        await fsp.mkdir(targetDir, { recursive: true });
        await new Promise((resolve, reject) => {
          execFile(unrar, ['x', '-o+', ...(password ? [`-p${password}`] : ['-p-']), filePath, targetDir + path.sep], { timeout: 300000, windowsHide: true }, (e) =>
            e ? reject(new Error(`Extraction failed: ${e.message}`)) : resolve()
          );
        });
        return targetDir;
      }
    }
    if (SEVENZ_RE.test(filePath)) {
      throw new Error('Extracting .7z/.rar/.zst archives requires 7-Zip (7z) or unrar installed on PATH');
    }
  }
  return await new Promise((resolve, reject) => {
    execFile('tar', ['-tf', filePath], { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) return reject(new Error(`Could not inspect archive: ${err.message}`));
      const entries = String(stdout || '').split(/\r?\n/).filter(Boolean);
      for (const entry of entries) {
        if (!isSafeArchiveEntry(entry)) {
          return reject(new Error(`Refused to extract archive with unsafe path: ${entry}`));
        }
      }
      fsp
        .mkdir(targetDir, { recursive: true })
        .then(() => {
          execFile('tar', ['-xf', filePath, '-C', targetDir], { timeout: 300000, windowsHide: true }, (e2) => {
            if (e2) reject(new Error(`Extraction failed: ${e2.message}`));
            else resolve(targetDir);
          });
        })
        .catch(reject);
    });
  });
}

/** Run an optional antivirus CLI scan (Windows Defender MpCmdRun or ClamAV clamscan) on a completed file. */
async function scanFileWithAv(filePath) {
  if (process.platform === 'win32') {
    const defender = await findExternalBin([
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe'),
      'MpCmdRun.exe',
    ]);
    if (!defender) return { status: 'skipped', detail: 'Windows Defender CLI not found' };
    return await new Promise((resolve) => {
      execFile(defender, ['-Scan', '-ScanType', '3', '-File', filePath, '-DisableRemediation'], { timeout: 120000, windowsHide: true }, (err, out) => {
        if (!err) return resolve({ status: 'clean', detail: 'Windows Defender: no threats found' });
        if (err.code === 2) return resolve({ status: 'infected', detail: String(out || 'Threat detected by Windows Defender').trim().slice(0, 300) });
        resolve({ status: 'error', detail: err.message });
      });
    });
  }
  const clam = await findExternalBin(['clamdscan', 'clamscan']);
  if (!clam) return { status: 'skipped', detail: 'No antivirus CLI (clamscan) found' };
  return await new Promise((resolve) => {
    execFile(clam, ['--no-summary', filePath], { timeout: 120000, windowsHide: true }, (err, out) => {
      if (!err) return resolve({ status: 'clean', detail: 'ClamAV: clean' });
      if (err.code === 1) return resolve({ status: 'infected', detail: String(out || 'Threat detected by ClamAV').trim().slice(0, 300) });
      resolve({ status: 'error', detail: err.message });
    });
  });
}

function sendCompletionWebhook(webhookUrl, payload) {
  if (!webhookUrl || !/^https?:\/\//i.test(webhookUrl)) return Promise.resolve();
  return fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'ReaDM-Webhook/0.4' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  }).catch(() => {}); // webhook delivery is best-effort and must never fail a completed download
}

function runPostDownloadCommand(template, vars) {
  const raw = String(template || '').trim();
  if (!raw) return Promise.resolve();
  const quote = (val) => {
    const s = String(val ?? '');
    return process.platform === 'win32' ? `"${s.replace(/"/g, '""')}"` : `'${s.replace(/'/g, "'\\''")}'`;
  };
  const cmd = raw.replace(/\{(file|dir|filename|url|sha256|category)\}/gi, (_, k) => quote(vars[k.toLowerCase()] || ''));
  return new Promise((resolve) => {
    exec(cmd, { timeout: 60000, windowsHide: true }, () => resolve());
  });
}

let hashWorker = null;
let hashSeq = 0;
const hashPending = new Map();
let hashIdleTimer = null;

function retireHashWorker() {
  clearTimeout(hashIdleTimer);
  if (!hashWorker || hashPending.size) return;
  hashWorker.unref();
  hashIdleTimer = setTimeout(() => {
    if (!hashPending.size && hashWorker) {
      const worker = hashWorker;
      hashWorker = null;
      worker.terminate().catch(() => {});
    }
  }, 5000);
  hashIdleTimer.unref?.();
}

function hashFileInWorker(filePath, algorithm) {
  if (!hashWorker) {
    try {
      hashWorker = new Worker(path.join(__dirname, 'hash-worker.js'));
      hashWorker.on('message', ({ id, hex, error }) => {
        const pending = hashPending.get(id);
        if (!pending) return;
        hashPending.delete(id);
        if (error) pending.reject(new Error(error));
        else pending.resolve(hex);
        retireHashWorker();
      });
      hashWorker.on('error', (err) => {
        for (const pending of hashPending.values()) pending.reject(err);
        hashPending.clear();
        hashWorker = null;
      });
      hashWorker.on('exit', () => (hashWorker = null));
      // Unref AFTER attaching 'message' listener (attaching 'message' re-refs the worker port).
      hashWorker.unref();
    } catch {
      return null;
    }
  }
  return new Promise((resolve, reject) => {
    clearTimeout(hashIdleTimer);
    const id = ++hashSeq;
    hashPending.set(id, { resolve, reject });
    hashWorker.postMessage({ id, filePath, algorithm });
  });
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
    http2Enabled: true,
    preferChromiumNet: false,
    proxy: normalizeProxyConfig(),
    dnsMode: 'cloudflare',
    dnsCustomUrl: '',
    speedLimiterOn: false,
    speedLimitKB: 512,
    speedSchedule: { enabled: false, start: '09:00', stop: '18:00', limitKB: 2048, days: [1, 2, 3, 4, 5] },
    bandwidthProfiles: [
      { id: 'unlimited', name: 'Unlimited', limitKB: 0 },
      { id: 'work', name: 'Work / Calls', limitKB: 1024 },
      { id: 'gaming', name: 'Gaming (low latency)', limitKB: 512 },
      { id: 'night', name: 'Night full speed', limitKB: 0 },
    ],
    duplicatePolicy: 'ask', // ask | rename | skip | resume
    deleteArchiveAfterExtract: false,
    archivePassword: '',
    avScanOnComplete: false,
    webhookUrl: '',
    postDownloadCommand: '',
    routingRules: [], // { name, enabled, site, ext, mime, urlRegex, minSizeMB, maxSizeMB, category, queueId, dir, tags, speedLimitKB, autoExtract }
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
    autoResumeOnReconnect: true,
    preventSleep: true,
    closeToTray: true,
    launchOnStartup: true,
    theme: 'dark',
    density: 'comfortable',
    serverPort: 47831,
    mediaButton: true, // extension shows a download button on videos
    mediaUseCookies: false, // pass browser cookies to yt-dlp
    siteRules: [], // { site, queueId, quality, maxConnections?, maxConcurrent? }: per-site rules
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

function ymdKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function emptyStats() {
  return {
    lifetime: { bytes: 0, completed: 0, peakSpeed: 0, speedSum: 0, speedSamples: 0, firstAt: Date.now() },
    daily: {},
    byCategory: {},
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
    this._dirty = { list: true, settings: true, stats: false };
    this._lastCheckpoint = 0;
    this._lastStatsFlush = 0;
    this._lastPruneDay = '';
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
    this.activeFile = path.join(dataDir, 'active.json');
    this.statsFile = path.join(dataDir, 'stats.json');
    this.settings = defaultSettings(downloadDir);
    this.stats = emptyStats();
    this._sessionStats = { startedAt: Date.now(), bytes: 0, completed: 0, peakSpeed: 0, speedSum: 0, speedSamples: 0 };
    this.items = new Map(); // id -> Download
    this._active = new Set(); // running Download / MediaJob instances
    this._snapCache = new Map(); // id -> cached serialized record for completed items
    this._jsonCache = new Map(); // id -> cached JSON string for completed items
    this._sealedCache = new Map(); // id -> { raw, sealed } avoids re-running OS DPAPI/keychain on every save
    this._hostConnCaps = new Map(); // host -> { cap, at } learned from 429/503 responses
    this._tempThrottle = null; // { limitKB, until, timer }
    this._lastScheduleLimiterActive = false;
    this._secretHolders = new Set(); // completed items that still hold in-memory secrets
    this.running = new Set(); // queue ids currently processing
    this._queueWorked = new Set(); // queues that started at least one file this run
    this.globalLimiter = new Limiter(0);
    this._saveTimer = null;
    this._scheduleKeys = {};
    this.legacyPairedBrowsers = []; // see load()
    this._sharedCtx = this._makeSharedCtx();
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
    // Overlay any newer lightweight active-download checkpoint saved after the last full list write.
    const activeCk = readJsonSafe(this.activeFile, isObject);
    const activeMap = activeCk.data || null;
    let skipped = 0;
    for (const rec of list.data || []) {
      try {
        if (!rec || typeof rec !== 'object' || !rec.id) throw new Error('not a download record');
        this._unseal(rec);
        const ck = activeMap && activeMap[rec.id];
        if (ck && rec.status !== 'completed' && Array.isArray(ck.segments) && ck.segments.length) {
          if ((ck.downloaded || 0) >= (rec.downloaded || 0)) {
            rec.segments = ck.segments;
            rec.downloaded = ck.downloaded;
          }
        }
        if (ACTIVE.has(rec.status)) rec.status = 'paused';
        this._attach(this._make(rec));
      } catch {
        skipped++; // one bad record must not hide the rest of the list
      }
    }
    if (skipped) this.recovered.push({ file: 'downloads.json', skippedRecords: skipped });

    const savedStats = readJsonSafe(this.statsFile, (d) => isObject(d) && isObject(d.lifetime));
    if (savedStats.data) {
      this.stats = {
        lifetime: { ...emptyStats().lifetime, ...savedStats.data.lifetime },
        daily: isObject(savedStats.data.daily) ? savedStats.data.daily : {},
        byCategory: isObject(savedStats.data.byCategory) ? savedStats.data.byCategory : {},
      };
    } else if (this.items.size) {
      this._seedStatsFromItems();
    }

    this._applyLimiter();
    this._applyDns();
    this._applyHttp();
    this._timer = setInterval(() => this._tick(), 1000);
    this._schedTimer = setInterval(() => this._checkSchedule(), 15000);
  }

  // Cookies and logins are stored encrypted (when a vault is available), in one field.
  // Ciphertext is cached per item so routine saves never re-run synchronous OS DPAPI/Keychain calls.
  _seal(r) {
    const secret = {};
    for (const k of SECRET_FIELDS) if (r[k] && (!Array.isArray(r[k]) || r[k].length)) secret[k] = r[k];
    if (!this.vault || !Object.keys(secret).length) {
      if (r.id) this._sealedCache.delete(r.id);
      return r;
    }
    for (const k of SECRET_FIELDS) delete r[k];
    const raw = JSON.stringify(secret);
    const cached = r.id ? this._sealedCache.get(r.id) : null;
    if (cached && cached.raw === raw) {
      if (cached.sealed) r.secret = cached.sealed;
      return r;
    }
    const sealed = this.vault.encrypt(raw); // null: cannot encrypt, so keep nothing
    if (r.id) this._sealedCache.set(r.id, { raw, sealed: sealed || null });
    if (sealed) r.secret = sealed;
    return r;
  }

  _unseal(rec) {
    const sealed = rec.secret;
    delete rec.secret;
    if (!sealed || !this.vault) return;
    try {
      const raw = this.vault.decrypt(sealed);
      const secret = JSON.parse(raw);
      for (const k of SECRET_FIELDS) if (k in secret) rec[k] = secret[k];
      if (rec.id) this._sealedCache.set(rec.id, { raw, sealed });
    } catch {} // unreadable (another user or machine): the download just asks for a new login
  }

  _make(rec) {
    return rec.kind === 'media' ? new MediaJob(rec, this._sharedCtx) : new Download(rec, this._sharedCtx);
  }

  _siteRuleFor(url) {
    const host = hostOf(url);
    if (!host) return null;
    const list = Array.isArray(this.settings.siteRules) ? this.settings.siteRules : [];
    const hits = list.filter((r) => r && typeof r.site === 'string' && wildcardMatch(r.site, host));
    if (!hits.length) return null;
    return hits.sort((a, b) => b.site.replace(/\*/g, '').length - a.site.replace(/\*/g, '').length)[0];
  }

  _getHostConnCap(host) {
    if (!host) return 0;
    let cap = 0;
    const learned = this._hostConnCaps.get(host);
    if (learned) {
      const age = Date.now() - learned.at;
      if (age < HOST_CAP_TTL_MS) {
        // Gradually recover concurrency (+1 per 5 min cooldown) instead of a flat 30m lock.
        const recovered = Math.floor(age / HOST_CAP_RECOVER_STEP_MS);
        cap = learned.cap + recovered;
      } else {
        this._hostConnCaps.delete(host);
      }
    }
    const rule = this._siteRuleFor(`https://${host}/`);
    if (rule?.maxConnections > 0) {
      cap = cap > 0 ? Math.min(cap, rule.maxConnections) : rule.maxConnections;
    }
    return cap;
  }

  _recordHostRateLimit(host, cap) {
    if (!host || !(cap > 0)) return;
    const prev = this._hostConnCaps.get(host);
    const next = prev && Date.now() - prev.at < HOST_CAP_TTL_MS ? Math.min(prev.cap, cap) : cap;
    this._hostConnCaps.set(host, { cap: Math.max(1, next), at: Date.now() });
  }

  // Live-getter shared context: avoids O(N) closure allocation across all items on every settings save.
  _makeSharedCtx() {
    const mgr = this;
    return {
      get tools() { return mgr.tools; },
      get useCookies() { return !!mgr.settings.mediaUseCookies; },
      get globalLimiter() { return mgr.globalLimiter; },
      get maxRetries() { return mgr.settings.maxRetries; },
      get timeout() { return mgr.settings.timeoutSec * 1000; },
      getHostConnCap: (host) => mgr._getHostConnCap(host),
      onHostRateLimit: (host, cap) => mgr._recordHostRateLimit(host, cap),
      getProxyForUrl: (url) => {
        const rule = mgr._siteRuleFor(url);
        return rule?.proxy ? normalizeProxyConfig(rule.proxy) : null;
      },
      proxyUrlFor: (url) => {
        const rule = mgr._siteRuleFor(url);
        return getProxyUrlFor(url, rule?.proxy || null);
      },
      // The server's name is known only after the first request: re-pick the
      // category (and its folder) unless the user chose them, and evaluate smart routing rules.
      onNamed: (r) => {
        if (!r.autoCategory) return;
        const routed = matchRoutingRules(mgr.settings.routingRules, {
          url: r.finalUrl || r.url,
          filename: r.filename,
          mime: r.mime,
          size: r.size,
        });
        if (routed) {
          if (routed.category) r.category = routed.category;
          if (routed.dir && !r.dirLocked) r.dir = routed.dir;
          if (routed.autoExtract && r.autoExtract == null) r.autoExtract = true;
          if (Array.isArray(routed.tags) && routed.tags.length) {
            r.tags = [...new Set([...(r.tags || []), ...routed.tags])];
          }
          if (routed.speedLimitKB > 0 && !r.speedLimit) r.speedLimit = routed.speedLimitKB * 1024;
          if (routed.category || routed.dir) return;
        }
        const cat = pickCategory(mgr.settings.categories, r.filename, r.finalUrl || r.url);
        r.category = cat.id;
        if (!r.dirLocked) r.dir = categoryDir(cat, mgr.settings.downloadDir, { url: r.finalUrl || r.url, filename: r.filename });
        if (r.autoExtract == null && cat.autoExtract) r.autoExtract = true;
      },
      isNameTaken: (dir, name, id) => {
        const set = mgr._reservedPaths.get(pathKey(dir, name));
        if (!set) return false;
        return set.size > 1 || !set.has(id);
      },
      reserveName: (_dir, _name, id) => {
        const d = mgr.items.get(id);
        if (d) mgr._syncPath(d);
      },
    };
  }

  _ctx() {
    return this._sharedCtx;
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

  _snapshotItem(d) {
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
  }

  _snapshotList() {
    return [...this.items.values()].map((d) => this._snapshotItem(d));
  }

  /**
   * Incremental serialization: completed items reuse cached JSON strings so
   * periodic 5-second checkpoints are O(active) instead of stringifying thousands
   * of immutable records every tick.
   */
  _serializeList() {
    const parts = [];
    for (const d of this.items.values()) {
      if (d.r.status === 'completed') {
        let json = this._jsonCache.get(d.id);
        if (!json) {
          json = JSON.stringify(this._snapshotItem(d));
          this._jsonCache.set(d.id, json);
        }
        parts.push(json);
      } else {
        parts.push(JSON.stringify(this._snapshotItem(d)));
      }
    }
    return `[${parts.join(',')}]`;
  }

  save({ list = true, settings = false, stats = false, immediateStats = false } = {}) {
    if (list) this._dirty.list = true;
    if (settings) this._dirty.settings = true;
    if (stats) this._dirty.stats = true;
    if (immediateStats) this._lastStatsFlush = 0;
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
        const text = this._serializeList();
        this._dirty.list = false;
        try {
          await writeAtomicAsync(this.listFile, text, { backup: true });
          await fsp.rm(this.activeFile, { force: true }).catch(() => {});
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
      if (this._dirty.stats && (!this._active.size || Date.now() - this._lastStatsFlush >= STATS_FLUSH_MS)) {
        const text = JSON.stringify(this.stats);
        this._dirty.stats = false;
        this._lastStatsFlush = Date.now();
        try {
          await writeAtomicAsync(this.statsFile, text, { backup: false });
        } catch (err) {
          this._dirty.stats = true;
          throw err;
        }
      }
    };
    const next = (this._flushing || Promise.resolve()).then(run);
    const settled = next.then(
      () => {
        if (this._flushing === settled) this._flushing = null;
      },
      () => {
        if (this._flushing === settled) this._flushing = null;
      }
    );
    this._flushing = settled;
    return next;
  }

  /** Synchronous write (shutdown, power actions, tests). `all` rewrites both files. */
  flush(all = false) {
    clearTimeout(this._saveTimer);
    if (all) this._dirty = { list: true, settings: true, stats: this._dirty.stats || this.stats.lifetime.bytes > 0 || this.stats.lifetime.completed > 0 };
    if (this._dirty.list) {
      writeAtomic(this.listFile, this._serializeList(), { backup: true });
      this._dirty.list = false;
      try {
        fs.rmSync(this.activeFile, { force: true });
      } catch {} // best-effort cleanup of superseded active checkpoint file
    }
    if (this._dirty.settings) {
      writeAtomic(this.settingsFile, JSON.stringify(this.settings), { backup: true });
      this._dirty.settings = false;
    }
    if (this._dirty.stats) {
      writeAtomic(this.statsFile, JSON.stringify(this.stats), { backup: false });
      this._dirty.stats = false;
      this._lastStatsFlush = Date.now();
    }
  }

  async shutdown() {
    clearInterval(this._timer);
    clearInterval(this._schedTimer);
    clearTimeout(this._saveTimer);
    if (this._tempThrottle?.timer) clearTimeout(this._tempThrottle.timer);
    this._tempThrottle = null;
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
    this._applyHttp();
    this.save({ list: false, settings: true });
    this.emit('settings', this.settings);
    for (const q of this.settings.queues) this._pump(q.id);
    return this.settings;
  }

  _isSpeedScheduleActive(now = new Date()) {
    const sc = this.settings.speedSchedule;
    if (!sc?.enabled || !(sc.limitKB > 0)) return false;
    if (!/^\d\d:\d\d$/.test(sc.start || '') || !/^\d\d:\d\d$/.test(sc.stop || '')) return false;
    const days = Array.isArray(sc.days) ? sc.days : DAYS;
    const [sh, sm] = sc.start.split(':').map(Number);
    const [eh, em] = sc.stop.split(':').map(Number);
    const cur = now.getHours() * 60 + now.getMinutes();
    const startMin = sh * 60 + sm;
    const stopMin = eh * 60 + em;
    if (startMin === stopMin) return false;
    if (startMin < stopMin) {
      return days.includes(now.getDay()) && cur >= startMin && cur < stopMin;
    }
    // Overnight schedule (e.g. 22:00 -> 06:00).
    if (cur >= startMin) return days.includes(now.getDay());
    if (cur < stopMin) return days.includes((now.getDay() + 6) % 7);
    return false;
  }

  setTemporaryThrottle(limitKB, durationMin = 30) {
    if (this._tempThrottle?.timer) clearTimeout(this._tempThrottle.timer);
    const kb = Math.max(0, Number(limitKB) || 0);
    const mins = Math.max(0, Number(durationMin) || 0);
    if (!kb || !mins) {
      this._tempThrottle = null;
    } else {
      const until = Date.now() + mins * 60 * 1000;
      const timer = setTimeout(() => {
        this._tempThrottle = null;
        this._applyLimiter();
        this.emit('throttle', this.getThrottleState());
      }, mins * 60 * 1000);
      timer.unref?.();
      this._tempThrottle = { limitKB: kb, until, timer };
    }
    this._applyLimiter();
    const state = this.getThrottleState();
    this.emit('throttle', state);
    return state;
  }

  getThrottleState() {
    const s = this.settings;
    const scheduledActive = this._isSpeedScheduleActive();
    const temp = this._tempThrottle && this._tempThrottle.until > Date.now()
      ? { limitKB: this._tempThrottle.limitKB, until: this._tempThrottle.until }
      : null;
    const caps = [];
    if (s.speedLimiterOn && s.speedLimitKB > 0) caps.push(s.speedLimitKB);
    if (scheduledActive && s.speedSchedule?.limitKB > 0) caps.push(s.speedSchedule.limitKB);
    if (temp) caps.push(temp.limitKB);
    return {
      tempThrottle: temp,
      scheduledActive,
      scheduledLimitKB: scheduledActive ? s.speedSchedule.limitKB : 0,
      effectiveLimitKB: caps.length ? Math.min(...caps) : 0,
    };
  }

  _applyLimiter() {
    const state = this.getThrottleState();
    this._lastScheduleLimiterActive = state.scheduledActive;
    this.globalLimiter.setRate(state.effectiveLimitKB > 0 ? state.effectiveLimitKB * 1024 : 0);
  }

  _applyHttp() {
    configureHttp({
      http2: this.settings.http2Enabled !== false,
      preferChromiumNet: !!this.settings.preferChromiumNet,
      proxy: this.settings.proxy || {},
    });
  }

  applyBandwidthProfile(profileId) {
    const list = Array.isArray(this.settings.bandwidthProfiles) ? this.settings.bandwidthProfiles : [];
    const prof = list.find((p) => p && p.id === profileId);
    if (!prof) throw new Error(`Unknown bandwidth profile: ${profileId}`);
    const kb = Math.max(0, Number(prof.limitKB) || 0);
    return this.updateSettings({
      speedLimiterOn: kb > 0,
      ...(kb > 0 ? { speedLimitKB: kb } : {}),
    });
  }

  _applyDns() {
    const s = this.settings;
    try {
      configureDns({ mode: s.dnsMode || 'system', customUrl: s.dnsCustomUrl || '' });
    } catch {
      configureDns({ mode: 'system', customUrl: '' });
    }
  }

  _seedStatsFromItems() {
    let seeded = false;
    let earliest = Date.now();
    for (const d of this.items.values()) {
      if (d.r.status !== 'completed') continue;
      const bytes = Math.max(0, d.r.size > 0 ? d.r.size : d.r.downloaded || 0);
      const ts = d.r.completedAt || d.r.addedAt || Date.now();
      if (ts < earliest) earliest = ts;
      const day = ymdKey(new Date(ts));
      this.stats.lifetime.bytes += bytes;
      this.stats.lifetime.completed += 1;
      const dEntry = (this.stats.daily[day] ||= { bytes: 0, completed: 0, peakSpeed: 0 });
      dEntry.bytes += bytes;
      dEntry.completed += 1;
      const catId = d.r.category || 'general';
      const cEntry = (this.stats.byCategory[catId] ||= { bytes: 0, completed: 0 });
      cEntry.bytes += bytes;
      cEntry.completed += 1;
      seeded = true;
    }
    if (seeded) {
      this.stats.lifetime.firstAt = earliest;
      this._pruneDailyStats();
      this._dirty.stats = true;
    }
  }

  _pruneDailyStats(day = ymdKey()) {
    if (this._lastPruneDay === day && Object.keys(this.stats.daily).length <= 30) return;
    this._lastPruneDay = day;
    const keys = Object.keys(this.stats.daily).sort();
    while (keys.length > 30) {
      delete this.stats.daily[keys.shift()];
    }
  }

  _recordStatsBytes(deltaBytes, catId) {
    if (!(deltaBytes > 0)) return;
    const day = ymdKey();
    this._sessionStats.bytes += deltaBytes;
    this.stats.lifetime.bytes += deltaBytes;
    const dEntry = (this.stats.daily[day] ||= { bytes: 0, completed: 0, peakSpeed: 0 });
    dEntry.bytes += deltaBytes;
    const cat = catId || 'general';
    const cEntry = (this.stats.byCategory[cat] ||= { bytes: 0, completed: 0 });
    cEntry.bytes += deltaBytes;
    this._pruneDailyStats(day);
    this._dirty.stats = true;
  }

  _recordStatsSpeed(totalSpeed) {
    if (!(totalSpeed > 0)) return;
    const spd = Math.round(totalSpeed);
    const day = ymdKey();
    this._sessionStats.speedSum += spd;
    this._sessionStats.speedSamples += 1;
    if (spd > this._sessionStats.peakSpeed) this._sessionStats.peakSpeed = spd;
    this.stats.lifetime.speedSum += spd;
    this.stats.lifetime.speedSamples += 1;
    if (spd > this.stats.lifetime.peakSpeed) this.stats.lifetime.peakSpeed = spd;
    const dEntry = (this.stats.daily[day] ||= { bytes: 0, completed: 0, peakSpeed: 0 });
    if (spd > dEntry.peakSpeed) dEntry.peakSpeed = spd;
    this._dirty.stats = true;
  }

  _recordStatsCompleted(d) {
    const cur = Math.max(d.r.downloaded || 0, d.r.size > 0 ? d.r.size : 0);
    const prev = d._statsBytes || 0;
    const rem = Math.max(0, cur - prev);
    d._statsBytes = cur;
    if (rem > 0) this._recordStatsBytes(rem, d.r.category);
    const day = ymdKey();
    this._sessionStats.completed += 1;
    this.stats.lifetime.completed += 1;
    const dEntry = (this.stats.daily[day] ||= { bytes: 0, completed: 0, peakSpeed: 0 });
    dEntry.completed += 1;
    const cat = d.r.category || 'general';
    const cEntry = (this.stats.byCategory[cat] ||= { bytes: 0, completed: 0 });
    cEntry.completed += 1;
    this._pruneDailyStats(day);
    this.save({ list: false, stats: true, immediateStats: true });
  }

  getStats() {
    const todayKey = ymdKey();
    const today = this.stats.daily[todayKey] || { bytes: 0, completed: 0, peakSpeed: 0 };
    const avg = (s) => (s.speedSamples > 0 ? Math.round(s.speedSum / s.speedSamples) : 0);
    const catNames = new Map((this.settings.categories || []).map((c) => [c.id, c.name]));
    const byCategory = Object.entries(this.stats.byCategory)
      .map(([id, v]) => ({
        id,
        name: catNames.get(id) || id,
        bytes: v.bytes || 0,
        completed: v.completed || 0,
      }))
      .filter((c) => c.bytes > 0 || c.completed > 0)
      .sort((a, b) => b.bytes - a.bytes || b.completed - a.completed);

    const dailyHistory = [];
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(now);
      dt.setDate(now.getDate() - i);
      const key = ymdKey(dt);
      const entry = this.stats.daily[key] || { bytes: 0, completed: 0, peakSpeed: 0 };
      dailyHistory.push({ date: key, bytes: entry.bytes || 0, completed: entry.completed || 0, peakSpeed: entry.peakSpeed || 0 });
    }

    return {
      session: {
        startedAt: this._sessionStats.startedAt,
        bytes: this._sessionStats.bytes,
        completed: this._sessionStats.completed,
        peakSpeed: this._sessionStats.peakSpeed,
        avgSpeed: avg(this._sessionStats),
      },
      today: {
        date: todayKey,
        bytes: today.bytes || 0,
        completed: today.completed || 0,
        peakSpeed: today.peakSpeed || 0,
      },
      lifetime: {
        firstAt: this.stats.lifetime.firstAt,
        bytes: this.stats.lifetime.bytes,
        completed: this.stats.lifetime.completed,
        peakSpeed: this.stats.lifetime.peakSpeed,
        avgSpeed: avg(this.stats.lifetime),
      },
      byCategory,
      dailyHistory,
    };
  }

  resetStats() {
    this.stats = emptyStats();
    this._sessionStats = { startedAt: Date.now(), bytes: 0, completed: 0, peakSpeed: 0, speedSum: 0, speedSamples: 0 };
    for (const d of this.items.values()) d._statsBytes = d.r.downloaded || 0;
    this.save({ list: false, stats: true, immediateStats: true });
    return this.getStats();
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
    d._statsBytes = d.r.downloaded || 0;
    this.items.set(d.id, d);
    this._syncPath(d);
    this._syncIndexes(d);
    this._syncActive(d);
    this._syncSecretHolder(d);
    d.on('update', () => {
      this._snapCache.delete(d.id);
      this._jsonCache.delete(d.id);
      this._syncPath(d);
      this._syncIndexes(d);
      this._syncActive(d);
      this._syncSecretHolder(d);
      this.save();
      this.emit('item', this.view(d));
    });
    d.on('retry', (_dl, err) => {
      const log = (d.r.retryLog ||= []);
      log.push({ at: Date.now(), attempt: d.retryState?.attempt || log.length + 1, error: err?.message || d.retryState?.error || 'Retrying' });
      if (log.length > 20) log.splice(0, log.length - 20);
      this.emit('item', this.view(d));
    });
    d.on('done', () => {
      this._syncActive(d);
      this._recordStatsCompleted(d);
      this.emit('completed', this.view(d));
      this._postComplete(d);
      if (d.r.queueId) this._pump(d.r.queueId);
    });
    d.on('failed', () => {
      this._syncActive(d);
      if (d.r.queueId) this._pump(d.r.queueId);
    });
    return d;
  }

  async _postComplete(d) {
    const r = d.r;
    const expected = normalizeExpectedHash(r.expectedHash) || normalizeExpectedHash(r.serverDigest);
    if (expected) {
      const source = normalizeExpectedHash(r.expectedHash) ? 'user' : 'server';
      try {
        const res = await this.hashFile(d.id, expected.algorithm);
        const ok = res.hex === expected.hex;
        r.checksum = { status: ok ? 'ok' : 'mismatch', algorithm: expected.algorithm, expected: expected.hex, actual: res.hex, source };
        this._snapCache.delete(d.id);
        this._jsonCache.delete(d.id);
        this.save();
        const v = this.view(d);
        this.emit('item', v);
        this.emit('checksum', v);
        if (!ok) return; // never auto-extract a file whose checksum failed
      } catch (err) {
        r.checksum = { status: 'error', algorithm: expected.algorithm, expected: expected.hex, error: err.message, source };
        this._snapCache.delete(d.id);
        this._jsonCache.delete(d.id);
        this.save();
        this.emit('item', this.view(d));
      }
    }
    if (this.settings.avScanOnComplete && d.finalPath()) {
      try {
        const scan = await scanFileWithAv(d.finalPath());
        r.avScan = scan;
        this._snapCache.delete(d.id);
        this._jsonCache.delete(d.id);
        this.save();
        this.emit('item', this.view(d));
        if (scan.status === 'infected') return; // halt extraction & hooks on infected file
      } catch {} // best-effort antivirus scan
    }
    if (r.autoExtract && ARCHIVE_RE.test(r.filename || '') && !MULTIPART_LATER_RE.test(r.filename || '')) {
      try {
        await this.extractDownload(d.id);
      } catch (err) {
        r.extractError = err.message;
        this._snapCache.delete(d.id);
        this._jsonCache.delete(d.id);
        this.save();
        this.emit('item', this.view(d));
      }
    }
    if (this.settings.webhookUrl) {
      sendCompletionWebhook(this.settings.webhookUrl, {
        event: 'completed',
        id: r.id,
        filename: r.filename,
        dir: r.dir,
        url: r.url,
        size: r.size,
        category: r.category,
        sha256: r.checksum?.algorithm === 'sha256' ? r.checksum.actual : '',
        completedAt: r.completedAt,
      });
    }
    if (this.settings.postDownloadCommand) {
      runPostDownloadCommand(this.settings.postDownloadCommand, {
        file: d.finalPath(),
        dir: r.dir,
        filename: r.filename,
        url: r.url,
        sha256: r.checksum?.algorithm === 'sha256' ? r.checksum.actual : '',
        category: r.category,
      });
    }
  }

  async extractDownload(id, { password } = {}) {
    const d = this.get(id);
    const filePath = d.finalPath();
    if (!ARCHIVE_RE.test(filePath)) throw new Error('Only .zip, .tar, .7z, .rar and .zst archives can be extracted');
    const baseName = d.r.filename.replace(ARCHIVE_RE, '') || 'extracted';
    let dest = path.join(d.r.dir, baseName);
    for (let i = 1; await fsp.access(dest).then(() => true, () => false); i++) {
      dest = path.join(d.r.dir, `${baseName} (${i})`);
    }
    await extractArchiveSafe(filePath, dest, { password: password ?? d.r.archivePassword ?? this.settings.archivePassword ?? '' });
    d.r.extractedTo = dest;
    delete d.r.extractError;
    if (this.settings.deleteArchiveAfterExtract) {
      await fsp.rm(filePath, { force: true }).catch(() => {});
    }
    this._snapCache.delete(d.id);
    this._jsonCache.delete(d.id);
    this.save();
    const v = this.view(d);
    this.emit('item', v);
    this.emit('extracted', v);
    return { extractedTo: dest };
  }

  view(d) {
    const r = d.r;
    return {
      id: r.id,
      kind: r.kind || 'file',
      format: r.formatLabel || '',
      site: r.site || '',
      url: r.url,
      finalUrl: r.finalUrl || '',
      mirrors: Array.isArray(r.mirrors) ? r.mirrors : [],
      activeMirror: r.activeMirror || '',
      httpVersion: r.httpVersion || '',
      redirectChain: Array.isArray(r.redirectChain) ? r.redirectChain : [],
      responseHeaders: r.responseHeaders || null,
      retryLog: Array.isArray(r.retryLog) ? r.retryLog : [],
      tags: Array.isArray(r.tags) ? r.tags : [],
      avScan: r.avScan ? { ...r.avScan } : null,
      filename: r.filename,
      dir: r.dir,
      size: r.size,
      downloaded: r.downloaded,
      status: r.status,
      phase: r.phase || '',
      error: r.error,
      wafBlocked: !!r.wafBlocked,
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
      checksum: r.checksum ? { ...r.checksum } : null,
      expectedHash: r.expectedHash ? { ...r.expectedHash } : null,
      serverDigest: r.serverDigest ? { ...r.serverDigest } : null,
      autoExtract: !!r.autoExtract,
      extractedTo: r.extractedTo || '',
      extractError: r.extractError || '',
      segments:
        r.status === 'completed' || !r.segments?.length
          ? []
          : r.segments.map(({ start, end, pos, active, speed, stalled, retrying }) => ({
              start,
              end,
              pos,
              active: !!active,
              speed: speed || 0,
              stalled: !!stalled,
              retrying: !!retrying,
            })),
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
   * Downloads of the same file: the same address, the same file path with a
   * different query (signed CDN links), or the same strong ETag + size / exact
   * filename + size across mirrors.
   */
  findSameFile(url, size = 0, { etag = '', filename = '' } = {}) {
    const exact = this.findByUrl(url);
    if (exact.length) return exact;
    const seen = new Set();
    const out = [];
    const push = (d) => {
      if (!d || seen.has(d.id)) return;
      seen.add(d.id);
      out.push(this.view(d));
    };

    const base = String(url).split(/[?#]/)[0];
    if (base !== url && FILE_PATH.test(base) && !DYNAMIC_PAGE.test(base)) {
      for (const [u, ids] of this._byUrl) {
        if (u.split(/[?#]/)[0] !== base) continue;
        for (const id of ids) {
          const d = this.items.get(id);
          if (!d) continue;
          if (size > 0 && d.r.size > 0 && d.r.size !== size) continue;
          push(d);
        }
      }
    }

    const strongEtag = etag && !String(etag).startsWith('W/') ? String(etag) : '';
    const lowerName = filename ? String(filename).toLowerCase() : '';
    if ((strongEtag && size > 0) || (lowerName && size > 0 && !DYNAMIC_PAGE.test(lowerName))) {
      for (const d of this.items.values()) {
        if (seen.has(d.id) || !(d.r.size > 0) || d.r.size !== size) continue;
        const etagMatch = strongEtag && d.r.etag && d.r.etag === strongEtag;
        const nameMatch = lowerName && d.r.filename && d.r.filename.toLowerCase() === lowerName;
        if (etagMatch || nameMatch) push(d);
      }
    }
    return out;
  }

  _tick() {
    if (this._active.size) {
      const progress = [];
      let totalSpeed = 0;
      for (const d of [...this._active]) {
        if (!d.running) {
          this._active.delete(d);
          continue;
        }
        d.sampleSpeed();
        const curBytes = d.r.downloaded || 0;
        const delta = curBytes - (d._statsBytes || 0);
        if (delta > 0) {
          d._statsBytes = curBytes;
          this._recordStatsBytes(delta, d.r.category);
        } else if (curBytes < (d._statsBytes || 0)) {
          d._statsBytes = curBytes; // redownload or non-resumable restart
        }
        totalSpeed += d.speed || 0;
        progress.push(this.view(d));
      }
      if (totalSpeed > 0) this._recordStatsSpeed(totalSpeed);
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

  // Every few seconds: datasync running downloads, then persist ONLY the tiny active
  // checkpoint map (active.json) instead of rewriting the entire downloads.json history.
  _checkpoint() {
    const now = Date.now();
    if (this._ckBusy || now - this._lastCheckpoint < CHECKPOINT_MS) return;
    this._ckBusy = true;
    this._lastCheckpoint = now;
    const active = [...this._active].filter((d) => d.running && d.checkpoint);
    const jobs = active.map((d) => () => d.checkpoint());
    runLimited(jobs, CHECKPOINT_CONCURRENCY)
      .then(async () => {
        if (!active.length) return;
        const map = {};
        for (const d of active) {
          const segs = d.savedSegments ? d.savedSegments() : [];
          if (!segs.length) continue;
          const downloaded = segs.reduce((n, s) => n + Math.max(0, s.pos - s.start), 0);
          map[d.id] = { downloaded, segments: segs };
        }
        if (Object.keys(map).length) {
          await writeAtomicAsync(this.activeFile, JSON.stringify(map), { backup: false });
        }
        if (this._dirty.stats && Date.now() - this._lastStatsFlush >= STATS_FLUSH_MS) {
          this.save({ list: false, stats: true });
        }
      })
      .catch(() => {}) // a failed checkpoint only costs resume precision; the next one retries
      .finally(() => (this._ckBusy = false));
  }

  // ---------- adding ----------

  async probe(url, extra = {}) {
    const p = await probeMeta(url, { ...extra, timeout: this.settings.timeoutSec * 1000 });
    const cat = pickCategory(this.settings.categories, p.filename, p.finalUrl);
    const matches = this.findSameFile(url, p.size, { etag: p.etag, filename: p.filename });
    return {
      url,
      finalUrl: p.finalUrl,
      httpVersion: p.httpVersion || '1.1',
      redirectChain: p.redirectChain || [],
      responseHeaders: p.responseHeaders || {},
      filename: p.filename,
      size: p.size,
      resumable: p.resumable,
      etag: p.etag || '',
      lastModified: p.lastModified || '',
      serverDigest: p.serverDigest || null,
      mime: p.mime,
      category: cat.id,
      dir: categoryDir(cat, this.settings.downloadDir, { url: p.finalUrl || url, filename: p.filename }),
      duplicates: matches.length,
      duplicateItems: matches.slice(0, 5).map(({ id, filename, status, downloaded, size }) => ({ id, filename, status, downloaded, size })),
      probedAt: Date.now(),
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
    const workerPromise = hashFileInWorker(filePath, algo);
    if (workerPromise) {
      try {
        const hex = await workerPromise;
        return { algorithm: algo, hex };
      } catch {
        // Fallback to main-thread 1 MB stream if Worker fails to start (e.g. restricted sandbox).
      }
    }
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash(algo);
      const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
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
    const dupPolicy = input.duplicatePolicy || this.settings.duplicatePolicy || 'ask';
    if (!input.force && (dupPolicy === 'skip' || dupPolicy === 'resume')) {
      const existing = this.findSameFile(url, input.size || 0, { filename: input.filename || '' })[0];
      if (existing) {
        if (dupPolicy === 'resume' && existing.status !== 'completed') this.start(existing.id);
        return existing;
      }
    }
    const guessName = sanitizeFilename(input.filename || filenameFromUrl(url) || 'download');
    const routed = matchRoutingRules(this.settings.routingRules, {
      url: input.finalUrl || url,
      filename: guessName,
      mime: input.mime || '',
      size: input.size > 0 ? input.size : -1,
    });
    const cats = this.settings.categories;
    const cat =
      cats.find((c) => c.id === (input.category || routed?.category)) || pickCategory(cats, guessName, url);
    const rule = this._siteRuleFor(input.finalUrl || url);
    const baseConns = input.connections || this.settings.connections;
    const connections = rule?.maxConnections > 0 ? Math.min(baseConns, rule.maxConnections) : baseConns;
    const finalUrl = input.finalUrl && /^https?:/i.test(String(input.finalUrl)) ? String(input.finalUrl).trim() : '';
    const parsedCsum = parseExpectedChecksum(input.expectedChecksum);
    const expectedHash = normalizeExpectedHash(input.expectedHash || (parsedCsum ? { algorithm: parsedCsum.algorithm, hex: parsedCsum.expected } : null));
    const mirrors = Array.isArray(input.mirrors)
      ? [...new Set(input.mirrors.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u) && u !== url))].slice(0, 16)
      : [];
    const tags = [...new Set([...(Array.isArray(routed?.tags) ? routed.tags : []), ...(Array.isArray(input.tags) ? input.tags : [])].map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    const queueId = input.queueId || routed?.queueId || (input.start === 'later' ? 'main' : null);
    const queueSpeedKB = queueId ? this.queue(queueId)?.speedLimitKB || 0 : 0;
    const initSpeedLimitKB = Math.max(0, Number(input.speedLimitKB) || routed?.speedLimitKB || queueSpeedKB || 0);
    const rec = {
      id: crypto.randomUUID(),
      url,
      ...(finalUrl ? { finalUrl } : {}),
      ...(mirrors.length ? { mirrors } : {}),
      ...(tags.length ? { tags } : {}),
      filename: guessName,
      filenameLocked: !!input.filename,
      dir: input.dir || rule?.saveDir || routed?.dir || categoryDir(cat, this.settings.downloadDir, { url: finalUrl || url, filename: guessName }),
      category: cat.id,
      autoCategory: !input.category && !routed?.category,
      dirLocked: !!(input.dir || rule?.saveDir || routed?.dir),
      queueId,
      referer: input.referer || '',
      cookies: input.cookies || '',
      userAgent: input.userAgent || '',
      extraHeaders: input.extraHeaders && typeof input.extraHeaders === 'object' ? input.extraHeaders : null,
      auth: input.auth || null,
      authorization: input.authorization || '',
      sourcePage: input.sourcePage || '',
      description: input.description || '',
      priority: Math.max(-1, Math.min(1, +input.priority || 0)),
      connections,
      ...(input.prefetchedProbe && typeof input.prefetchedProbe === 'object' ? { prefetchedProbe: input.prefetchedProbe } : {}),
      speedLimit: initSpeedLimitKB * 1024,
      size: input.size > 0 ? input.size : -1,
      downloaded: 0,
      resumable: false,
      segments: [],
      expectedHash,
      autoExtract: input.autoExtract != null ? !!input.autoExtract : !!cat.autoExtract,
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
  addMedia(input, { quiet = false } = {}) {
    const url = assertWebUrl(input.url);
    const cats = this.settings.categories;
    const cat = cats.find((c) => c.id === (input.audioOnly ? 'music' : 'video')) || cats[0];
    const rule = this._siteRuleFor(input.sourcePage || url);
    const subtitles = Array.isArray(input.subtitles)
      ? input.subtitles
          .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
          .slice(0, 6)
          .map((s) => ({ url: s.url.slice(0, 8192), label: String(s.label || '').slice(0, 80) }))
      : [];
    const rec = {
      id: crypto.randomUUID(),
      kind: 'media',
      url,
      // Placeholder until yt-dlp reports the real file name.
      filename: sanitizeFilename(input.title || 'video') + (input.audioOnly ? '.m4a' : '.mp4'),
      title: String(input.title || '').trim(),
      dir: input.dir || rule?.saveDir || categoryDir(cat, this.settings.downloadDir, { url, filename: sanitizeFilename(input.title || 'video') + (input.audioOnly ? '.m4a' : '.mp4') }),
      category: cat.id,
      queueId: input.queueId || (input.start === 'later' ? 'main' : null),
      referer: input.referer || '',
      sourcePage: input.sourcePage || '',
      userAgent: input.userAgent || '',
      cookieList: this.settings.mediaUseCookies ? input.cookieList || null : null,
      ...(subtitles.length ? { subtitles } : {}),
      description: input.description || '',
      priority: Math.max(-1, Math.min(1, +input.priority || 0)),
      format: input.format || 'bv*+ba/b',
      formatLabel: input.formatLabel || '',
      audioOnly: !!input.audioOnly,
      audioFormat: input.audioFormat || '',
      embedSubs: !!input.embedSubs,
      subLangs: input.subLangs || '',
      embedMetadata: !!input.embedMetadata,
      embedThumbnail: !!input.embedThumbnail,
      embedChapters: !!input.embedChapters,
      sponsorblock: input.sponsorblock || '',
      clipRange: input.clipRange || '',
      codec: input.codec || '',
      liveFromStart: !!input.liveFromStart,
      isLive: !!input.isLive,
      videoId: input.videoId || '',
      site: input.site || '',
      impersonate: !!input.impersonate,
      genericImpersonate: !!input.genericImpersonate,
      estimate: input.estimate > 0 ? input.estimate : 0,
      connections: Math.min(16, this.settings.connections),
      ...(input.prefetchedProbe && typeof input.prefetchedProbe === 'object' ? { prefetchedProbe: input.prefetchedProbe } : {}),
      speedLimit: 0,
      size: input.estimate > 0 ? input.estimate : -1,
      downloaded: 0,
      resumable: true,
      segments: [],
      status: 'paused',
      addedAt: Date.now(),
    };
    const d = this._attach(this._make(rec));
    const v = this.view(d);
    if (!quiet) {
      this.save();
      this.emit('added', v);
      if (input.start === 'now') d.start();
      else if (rec.queueId) this._pump(rec.queueId);
    }
    return v;
  }

  addMediaMany(inputs = []) {
    const views = [];
    const queues = new Set();
    for (const input of inputs) {
      try {
        const v = this.addMedia(input, { quiet: true });
        views.push({ v, start: input.start });
      } catch {} // skip invalid playlist entry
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
    const structured = parseStructuredImport(text);
    if (structured && structured.length) {
      if (structured.length > MAX_IMPORT_URLS) {
        throw new Error(`The list has ${structured.length} addresses; import at most ${MAX_IMPORT_URLS} at a time`);
      }
      return this.addItems(structured.map((item) => ({ start: 'later', ...common, ...item })));
    }
    const urls = extractUrls(text);
    if (urls.length > MAX_IMPORT_URLS) {
      throw new Error(`The list has ${urls.length} addresses; import at most ${MAX_IMPORT_URLS} at a time`);
    }
    return this.addMany(urls, { start: 'later', ...common });
  }

  /** Apply a SHA256SUMS / MD5SUMS sidecar listing to matching downloads by filename. */
  applyChecksumSidecar(text) {
    const map = parseChecksumSidecar(text);
    if (!map.size) return { matched: 0 };
    const updated = [];
    for (const d of this.items.values()) {
      const hit = map.get(String(d.r.filename || '').toLowerCase());
      if (!hit) continue;
      d.r.expectedHash = hit;
      this._snapCache.delete(d.id);
      this._jsonCache.delete(d.id);
      updated.push(this.view(d));
    }
    if (updated.length) {
      this.save();
      this.emit('items', updated);
    }
    return { matched: updated.length };
  }

  exportText(ids) {
    const pick = ids?.length ? ids.map((id) => this.get(id)) : [...this.items.values()];
    return pick.map((d) => d.r.url).join('\r\n') + '\r\n';
  }

  exportHistoryCsv(ids) {
    const pick = ids?.length ? ids.map((id) => this.get(id)) : [...this.items.values()];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = ['Filename,URL,Status,Size,Downloaded,Category,Queue,Tags,AddedAt,CompletedAt'];
    for (const d of pick) {
      const r = d.r;
      rows.push([
        r.filename,
        r.url,
        r.status,
        r.size,
        r.downloaded,
        r.category,
        r.queueId || '',
        (r.tags || []).join(' '),
        r.addedAt ? new Date(r.addedAt).toISOString() : '',
        r.completedAt ? new Date(r.completedAt).toISOString() : '',
      ].map(esc).join(','));
    }
    return rows.join('\r\n') + '\r\n';
  }

  exportHistoryJson(ids) {
    const pick = ids?.length ? ids.map((id) => this.get(id)) : [...this.items.values()];
    return JSON.stringify(pick.map((d) => this.view(d)), null, 2);
  }

  exportBackup() {
    const settingsCopy = structuredClone(this.settings);
    // Strip proxy password from plain JSON backup for safety.
    if (settingsCopy.proxy) settingsCopy.proxy.pass = '';
    return {
      version: 1,
      exportedAt: Date.now(),
      settings: settingsCopy,
      stats: structuredClone(this.stats),
    };
  }

  importBackup(bundle) {
    if (!bundle || typeof bundle !== 'object' || !bundle.settings || typeof bundle.settings !== 'object') {
      throw new Error('Invalid Rea DM backup bundle');
    }
    const { pairedBrowsers: _ignore, ...safeSettings } = bundle.settings;
    this.updateSettings(safeSettings);
    if (bundle.stats && typeof bundle.stats === 'object' && bundle.stats.lifetime) {
      this.stats = {
        lifetime: { ...emptyStats().lifetime, ...bundle.stats.lifetime },
        daily: typeof bundle.stats.daily === 'object' && bundle.stats.daily ? bundle.stats.daily : {},
        byCategory: typeof bundle.stats.byCategory === 'object' && bundle.stats.byCategory ? bundle.stats.byCategory : {},
      };
      this.save({ list: false, stats: true, immediateStats: true });
    }
    return { ok: true };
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
   * Auto-resume downloads that failed with transient network errors (e.g. Wi-Fi
   * drop or laptop sleep) when connectivity returns.
   */
  retryTransientFailed() {
    if (this.settings.autoResumeOnReconnect === false) return [];
    const candidates = [];
    for (const d of this.items.values()) {
      if (d.running || d.r.status !== 'error') continue;
      if (TRANSIENT_NET_ERR.test(d.r.error || '')) candidates.push(d);
    }
    const resumed = [];
    candidates.forEach((d, idx) => {
      resumed.push(d.id);
      if (idx === 0) d.start();
      else {
        const t = setTimeout(() => !d.running && d.r.status === 'error' && d.start(), Math.min(idx * 400, 4000));
        t.unref?.();
      }
    });
    return resumed;
  }

  /**
   * Safely rename and/or move a completed download on disk (or an unstarted one in metadata).
   */
  async moveItemFile(id, { filename, dir } = {}) {
    const d = this.get(id);
    if (d.running) throw new Error('Pause the download before renaming or moving it');
    if (d.r.status !== 'completed') {
      return this.setItem(id, { ...(filename ? { filename } : {}), ...(dir ? { dir } : {}) });
    }
    const nextName = filename ? sanitizeFilename(filename) : d.r.filename;
    const nextDir = dir ? path.resolve(String(dir).trim()) : d.r.dir;
    const src = d.finalPath();
    const dest = path.join(nextDir, nextName);
    if (pathKey(path.dirname(src), path.basename(src)) !== pathKey(nextDir, nextName)) {
      if (!(await fsp.access(src).then(() => true, () => false))) {
        throw new Error('Completed file not found on disk');
      }
      if (await fsp.access(dest).then(() => true, () => false)) {
        throw new Error(`A file named "${nextName}" already exists in that folder`);
      }
      await fsp.mkdir(nextDir, { recursive: true });
      try {
        await fsp.rename(src, dest);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        await fsp.rm(src, { force: true }).catch(() => {});
      }
    }
    d.r.filename = nextName;
    d.r.dir = nextDir;
    d.r.filenameLocked = true;
    d.r.dirLocked = true;
    if (d.r.kind === 'media') d.r.filePath = dest;
    this._snapCache.delete(d.id);
    this._jsonCache.delete(d.id);
    this._syncPath(d);
    this.save();
    const v = this.view(d);
    this.emit('item', v);
    return v;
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
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          d.off('update', check);
          resolve();
        }, 3000);
        const check = () => {
          if (!d.running) {
            clearTimeout(timer);
            d.off('update', check);
            resolve();
          }
        };
        d.on('update', check);
        d.pause();
        check();
      });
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
      this._jsonCache.delete(id);
      this._sealedCache.delete(id);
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
    if ('autoExtract' in patch) d.r.autoExtract = !!patch.autoExtract;
    if ('expectedHash' in patch) d.r.expectedHash = normalizeExpectedHash(patch.expectedHash);
    if ('tags' in patch) {
      const rawTags = Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(/[\s,]+/);
      d.r.tags = [...new Set(rawTags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    }
    if ('mirrors' in patch && Array.isArray(patch.mirrors)) {
      d.r.mirrors = [...new Set(patch.mirrors.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 16);
    }
    this._snapCache.delete(d.id);
    this._jsonCache.delete(d.id);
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
    this.save({ list: false, settings: true });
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
      speedLimitKB: Math.max(0, Math.floor(Number(q.speedLimitKB) || 0)),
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
    let nextIdx;
    if (typeof direction === 'number' && Number.isFinite(direction)) {
      nextIdx = Math.max(0, Math.min(members.length, Math.round(direction)));
    } else {
      nextIdx = direction === 'top' ? 0 : direction === 'up' ? Math.max(0, idx - 1) : direction === 'down' ? Math.min(members.length, idx + 1) : idx;
    }
    // Match destination neighbor's priority tier when crossing priorities so the move always takes effect.
    const neighbor = members[Math.min(nextIdx, members.length - 1)];
    if (neighbor && nextIdx < idx && (neighbor.r.priority || 0) > (target.r.priority || 0)) {
      target.r.priority = neighbor.r.priority || 0;
    } else if (neighbor && nextIdx > idx && (neighbor.r.priority || 0) < (target.r.priority || 0)) {
      target.r.priority = neighbor.r.priority || 0;
    }
    members.splice(nextIdx, 0, target);
    const views = [];
    for (let i = 0; i < members.length; i++) {
      members[i].r.queueOrder = i + 1;
      this._snapCache.delete(members[i].id);
      this._jsonCache.delete(members[i].id);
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
    let active = 0;
    const activeByHost = new Map();
    for (const d of this._active) {
      if (!d.running) continue;
      const h = hostOf(d.r.finalUrl || d.r.url);
      if (h) activeByHost.set(h, (activeByHost.get(h) || 0) + 1);
    }
    for (const d of members) if (d.running) active++;
    const waiting = members.filter(
      (d) => !d.running && (d.r.status === 'paused' || (q.retryFailed && d.r.status === 'error' && !d._queueTried))
    );
    for (const d of waiting) {
      if (active >= q.concurrent) break;
      const host = hostOf(d.r.finalUrl || d.r.url);
      const rule = host ? this._siteRuleFor(d.r.finalUrl || d.r.url) : null;
      if (rule?.maxConcurrent > 0 && (activeByHost.get(host) || 0) >= rule.maxConcurrent) continue;
      if (d.r.status === 'error') d._queueTried = true; // one retry per queue run
      d.start();
      active++;
      if (host) activeByHost.set(host, (activeByHost.get(host) || 0) + 1);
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
    const schedLim = this._isSpeedScheduleActive(now);
    if (schedLim !== this._lastScheduleLimiterActive) {
      this._applyLimiter();
      this.emit('throttle', this.getThrottleState());
    }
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

  /** Export a unified per-site profile list combining siteRules and captureSkipSites. */
  exportSiteProfiles() {
    const bySite = new Map();
    for (const r of this.settings.siteRules || []) {
      const p = normalizeSiteProfile(r);
      if (p) bySite.set(p.site, p);
    }
    for (const host of this.settings.captureSkipSites || []) {
      const site = String(host || '').trim().toLowerCase();
      if (!site) continue;
      const cur = bySite.get(site) || normalizeSiteProfile({ site });
      if (cur) {
        cur.skipCapture = true;
        bySite.set(site, cur);
      }
    }
    return { version: 1, exportedAt: Date.now(), profiles: [...bySite.values()] };
  }

  /** Import unified site profiles, syncing both siteRules and captureSkipSites. */
  importSiteProfiles(input) {
    const rawList = Array.isArray(input) ? input : Array.isArray(input?.profiles) ? input.profiles : [];
    const profiles = rawList.slice(0, 500).map(normalizeSiteProfile).filter(Boolean);
    const rules = [];
    const skip = new Set();
    for (const p of profiles) {
      if (p.skipCapture) skip.add(p.site);
      const hasRule =
        p.queueId ||
        p.quality ||
        p.maxConnections > 0 ||
        p.maxConcurrent > 0 ||
        p.captureExts.length > 0 ||
        p.saveDir ||
        p.hideVideoBtn ||
        p.allowAuth;
      if (hasRule) {
        const entry = { site: p.site };
        if (p.queueId) entry.queueId = p.queueId;
        if (p.quality) entry.quality = p.quality;
        if (p.maxConnections > 0) entry.maxConnections = p.maxConnections;
        if (p.maxConcurrent > 0) entry.maxConcurrent = p.maxConcurrent;
        if (p.captureExts.length) entry.captureExts = p.captureExts;
        if (p.saveDir) entry.saveDir = p.saveDir;
        if (p.hideVideoBtn) entry.hideVideoBtn = true;
        if (p.allowAuth) entry.allowAuth = true;
        rules.push(entry);
      }
    }
    this.updateSettings({ siteRules: rules, captureSkipSites: [...skip] });
    this.emit('profiles', this.exportSiteProfiles());
    return { ok: true, count: profiles.length, ...this.exportSiteProfiles(), siteRules: this.settings.siteRules, captureSkipSites: this.settings.captureSkipSites };
  }

  /** Ask paired browser extensions to download a WAF-blocked URL via Chrome instead. */
  requestBrowserFallback(id) {
    const d = this.get(id);
    const payload = { id: d.id, url: d.r.url, filename: d.r.filename };
    this.emit('browser-fallback', payload);
    return payload;
  }

  /** Group expired downloads from the same sourcePage and ask the extension to refresh them. */
  requestBatchRefresh(sourcePage) {
    const page = String(sourcePage || '').trim();
    if (!/^https?:\/\//i.test(page)) throw new Error('Valid source page required');
    const items = [];
    for (const d of this.items.values()) {
      if (d.r.status === 'error' && d.r.kind !== 'media' && (d.r.sourcePage === page || d.r.referer === page)) {
        items.push({ id: d.id, filename: d.r.filename, url: d.r.url });
      }
    }
    if (!items.length) throw new Error('No failed downloads found for this page');
    const payload = { sourcePage: page, items };
    this.emit('refresh-batch', payload);
    return payload;
  }
}

module.exports = { MAX_IMPORT_URLS, Manager, PART_EXT, defaultSettings, normalizeExpectedHash, isSafeArchiveEntry };
