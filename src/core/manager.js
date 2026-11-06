'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Download, PART_EXT } = require('./download');
const { MediaJob, mediaInfo, assertWebUrl, sweepCookieFiles } = require('./media');
const { Limiter } = require('./limiter');
const { probe, filenameFromUrl, sanitizeFilename } = require('./http');
const { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandBatch, extractUrls } = require('./rules');

const ACTIVE = new Set(['connecting', 'downloading']);
const DAYS = [0, 1, 2, 3, 4, 5, 6];

function defaultSettings(downloadDir) {
  return {
    downloadDir,
    connections: 8,
    maxRetries: 8,
    timeoutSec: 30,
    speedLimiterOn: false,
    speedLimitKB: 512,
    clipboardMonitor: true,
    captureExts: [
      ...new Set(DEFAULT_CATEGORIES.flatMap((c) => c.exts)),
    ],
    captureEnabled: true,
    captureMinSizeKB: 0,
    captureSkipSites: [],
    showAddDialog: true,
    startQueueOnLater: false,
    showCompleteNotice: true,
    closeToTray: true,
    launchOnStartup: false,
    serverPort: 47831,
    mediaButton: true, // extension shows a download button on videos
    mediaUseCookies: false, // pass browser cookies to yt-dlp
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
  constructor({ dataDir, downloadDir, tools = null }) {
    super();
    this.tools = tools; // MediaTools, for yt-dlp jobs
    this.dataDir = dataDir;
    this.settingsFile = path.join(dataDir, 'settings.json');
    this.listFile = path.join(dataDir, 'downloads.json');
    this.settings = defaultSettings(downloadDir);
    this.items = new Map(); // id -> Download
    this.running = new Set(); // queue ids currently processing
    this._queueWorked = new Set(); // queues that started at least one file this run
    this.globalLimiter = new Limiter(0);
    this._saveTimer = null;
    this._scheduleKeys = {};
  }

  // ---------- persistence ----------

  load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    sweepCookieFiles();
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      this.settings = { ...this.settings, ...saved };
    } catch {}
    try {
      const list = JSON.parse(fs.readFileSync(this.listFile, 'utf8'));
      for (const rec of list) {
        if (ACTIVE.has(rec.status)) rec.status = 'paused';
        this._attach(this._make(rec));
      }
    } catch {}
    this._applyLimiter();
    this._timer = setInterval(() => this._tick(), 1000);
    this._schedTimer = setInterval(() => this._checkSchedule(), 15000);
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
        for (const d of this.items.values()) {
          if (d.id !== id && d.r.status !== 'completed' && d.r.dir === dir && d.r.filename === name) return true;
        }
        return false;
      },
    };
  }

  save() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), 400);
  }

  flush() {
    clearTimeout(this._saveTimer);
    const list = [...this.items.values()].map((d) => {
      const r = { ...d.r };
      if (r.kind === 'media' && !this.settings.mediaUseCookies) delete r.cookieList;
      // A finished download has no use for a saved login; keep it in memory only.
      if (r.status === 'completed') {
        delete r.cookies;
        delete r.cookieList;
        delete r.auth;
      }
      r.segments = (r.segments || []).map(({ start, end, pos }) => ({ start, end, pos }));
      return r;
    });
    const write = (file, data) => {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
      fs.renameSync(tmp, file);
    };
    write(this.listFile, list);
    write(this.settingsFile, this.settings);
  }

  async shutdown() {
    clearInterval(this._timer);
    clearInterval(this._schedTimer);
    const waits = [];
    for (const d of this.items.values()) {
      if (d.running) {
        waits.push(new Promise((r) => d.once('update', r)));
        d.pause();
      }
    }
    await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 3000))]);
    this.flush();
  }

  // ---------- settings ----------

  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this._applyLimiter();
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

  // ---------- list ----------

  _attach(d) {
    this.items.set(d.id, d);
    d.on('update', () => {
      this.save();
      this.emit('item', this.view(d));
    });
    d.on('done', () => {
      this.emit('completed', this.view(d));
      if (d.r.queueId) this._pump(d.r.queueId);
    });
    d.on('failed', () => {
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
      error: r.error,
      resumable: r.resumable,
      category: r.category,
      queueId: r.queueId,
      description: r.description,
      referer: r.referer,
      addedAt: r.addedAt,
      completedAt: r.completedAt,
      lastTry: r.lastTry,
      connections: r.connections,
      activeConnections: d.workers.size,
      speedLimit: r.speedLimit || 0,
      speed: Math.round(d.speed),
      segments: (r.segments || []).map(({ start, end, pos, active }) => ({ start, end, pos, active: !!active })),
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
    return [...this.items.values()].filter((d) => d.r.url === url).map((d) => this.view(d));
  }

  _tick() {
    const progress = [];
    for (const d of this.items.values()) {
      if (!d.running) continue;
      d.sampleSpeed();
      progress.push(this.view(d));
    }
    if (progress.length) this.emit('progress', progress);
  }

  // ---------- adding ----------

  async probe(url, extra = {}) {
    const p = await probe(url, { ...extra, timeout: this.settings.timeoutSec * 1000 });
    p.res.destroy();
    const cat = pickCategory(this.settings.categories, p.filename, p.finalUrl);
    return {
      url,
      finalUrl: p.finalUrl,
      filename: p.filename,
      size: p.size,
      resumable: p.resumable,
      mime: p.mime,
      category: cat.id,
      dir: categoryDir(cat, this.settings.downloadDir),
      duplicates: this.findByUrl(url).length,
    };
  }

  /**
   * input: { url, filename?, dir?, category?, queueId?, start?: 'now'|'later'|'none',
   *          referer?, cookies?, userAgent?, description?, connections?, auth? }
   */
  add(input) {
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
      description: input.description || '',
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
    this.save();
    this.emit('added', this.view(d));
    if (input.start === 'now') d.start();
    else if (rec.queueId) this._pump(rec.queueId);
    return this.view(d);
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
      dir: input.dir || categoryDir(cat, this.settings.downloadDir),
      category: cat.id,
      queueId: input.queueId || (input.start === 'later' ? 'main' : null),
      referer: input.referer || '',
      userAgent: input.userAgent || '',
      cookieList: this.settings.mediaUseCookies ? input.cookieList || null : null,
      description: input.description || '',
      format: input.format || 'bv*+ba/b',
      formatLabel: input.formatLabel || '',
      audioOnly: !!input.audioOnly,
      videoId: input.videoId || '',
      site: input.site || '',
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

  addMany(urls, common = {}) {
    return urls.map((url) => this.add({ ...common, url }));
  }

  addBatch(spec, common = {}) {
    return this.addMany(expandBatch(spec), { start: 'later', ...common });
  }

  importText(text, common = {}) {
    return this.addMany(extractUrls(text), { start: 'later', ...common });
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
    for (const q of this.running) this.stopQueue(q);
    for (const d of this.items.values()) d.pause();
  }

  async redownload(id) {
    const d = this.get(id);
    d.pause();
    if (d.r.kind === 'media') {
      await d.cleanup();
      if (d.r.filePath) await fsp.rm(d.r.filePath, { force: true }).catch(() => {});
      d.r.filePath = null;
    } else {
      await fsp.rm(d.finalPath(), { force: true }).catch(() => {});
      await fsp.rm(d.partPath(), { force: true }).catch(() => {});
    }
    Object.assign(d.r, { status: 'paused', segments: [], downloaded: 0, completedAt: null, error: null });
    d.r.filenameReserved = false;
    d.start();
  }

  async remove(ids, { deleteFiles = false } = {}) {
    for (const id of ids) {
      const d = this.items.get(id);
      if (!d) continue;
      if (d.running) {
        const stopped = new Promise((r) => d.once('update', r));
        d.pause();
        await Promise.race([stopped, new Promise((r) => setTimeout(r, 2000))]);
      }
      if (d.r.status !== 'completed') {
        if (d.r.kind === 'media') await d.cleanup();
        // Windows may still hold the handle for a moment after a stop.
        else await fsp.rm(d.partPath(), { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
      }
      else if (deleteFiles) await fsp.rm(d.finalPath(), { force: true }).catch(() => {});
      d.removeAllListeners();
      this.items.delete(id);
      this.emit('removed', id);
    }
    this.save();
  }

  removeCompleted() {
    const ids = [...this.items.values()].filter((d) => d.r.status === 'completed').map((d) => d.id);
    return this.remove(ids);
  }

  setItem(id, patch) {
    const d = this.get(id);
    const allowed = ['description', 'queueId', 'referer', 'connections', 'url'];
    for (const k of allowed) if (k in patch) d.r[k] = patch[k];
    if ('speedLimitKB' in patch) d.setSpeedLimit(Math.max(0, patch.speedLimitKB) * 1024);
    this.save();
    this.emit('item', this.view(d));
    if (d.r.queueId) this._pump(d.r.queueId);
    return this.view(d);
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
    for (const d of this.items.values()) if (d.r.queueId === id) d.r.queueId = 'main';
    this.updateSettings({ queues: this.settings.queues.filter((q) => q.id !== id) });
  }

  queueStatus() {
    return this.settings.queues.map((q) => ({ ...q, running: this.running.has(q.id) }));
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
    for (const d of this.items.values()) if (d.r.queueId === id && d.running) d.pause();
    this.emit('queues', this.queueStatus());
  }

  _pump(id) {
    if (!this.running.has(id)) return;
    const q = this.queue(id);
    if (!q) return this.running.delete(id);
    const members = [...this.items.values()].filter((d) => d.r.queueId === id).sort((a, b) => a.r.addedAt - b.r.addedAt);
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

module.exports = { Manager, PART_EXT, defaultSettings };
