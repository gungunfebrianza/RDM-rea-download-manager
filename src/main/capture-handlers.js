'use strict';

const { wildcardMatch } = require('../core/rules');
const { CAPABILITIES, normalizeThrottleState } = require('../shared/bridge-contract');

const RECENT = 15; // finished rows the extension popup lists after the active ones
const UNDO_MS = 2 * 60 * 1000; // how long "Undo" in the browser can take a download back
const WAIT_MAX_MS = 20000; // the longest a /downloads request is held open
const MAX_WAITERS = 8; // more held requests than any set of browsers needs
const STRUCTURAL_CHANGES = ['added', 'added-many', 'item', 'items', 'removed', 'removed-many', 'completed'];
const CHANGES = [...STRUCTURAL_CHANGES, 'progress'];
const SSE_MAX_BUFFERED_BYTES = 512 * 1024;
const EXPIRED = /\b(401|403|404|410)\b|expired|forbidden|not found|gone/i;

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** The site rule for a page or file address, or null. More specific patterns win. */
function siteRuleFor(rules, ...urls) {
  const list = Array.isArray(rules) ? rules : [];
  for (const url of urls) {
    const host = hostOf(url);
    if (!host) continue;
    const hits = list.filter((r) => r && typeof r.site === 'string' && wildcardMatch(r.site, host));
    if (hits.length) return hits.sort((a, b) => b.site.replace(/\*/g, '').length - a.site.replace(/\*/g, '').length)[0];
  }
  return null;
}

/** What the extension popup shows for one download. No cookies, logins or folders. */
function summary(v) {
  return {
    id: v.id,
    kind: v.kind,
    filename: v.filename,
    status: v.status,
    size: v.size,
    downloaded: v.downloaded,
    speed: v.speed,
    error: v.error || '',
    url: v.url,
    sourcePage: v.sourcePage || '',
    addedAt: v.addedAt,
    completedAt: v.completedAt || null,
    checksum: v.checksum ? { status: v.checksum.status, algorithm: v.checksum.algorithm } : null,
    wafBlocked: !!v.wafBlocked,
    needsRefresh: v.status === 'error' && v.kind !== 'media' && !!(v.sourcePage || v.referer) && EXPIRED.test(v.error || ''),
  };
}

const ACTIVE = new Set(['downloading', 'connecting']);

/**
 * The capture server's handlers, kept free of Electron so tests can drive them.
 * ui: { showWindow(), emit(name, payload), openFile(id), showInFolder(id), version, now? }
 */
function createCaptureHandlers({ manager, ui, now = Date.now }) {
  const queueList = () => (manager.settings.queues || []).map((q) => ({ id: q.id, name: q.name }));

  // Long polling: the extension asks "anything newer than rev?" and the answer
  // waits until the list changes (or WAIT_MAX_MS pass). Changes reach the browser
  // at once, and an idle popup asks a few times a minute instead of every 1.5 s.
  // The manager is only listened to while someone waits, so nothing piles up.
  let rev = 1;
  const waiters = new Set();
  const sseClients = new Set(); // active GET /events Server-Sent Events streams
  let sseFlushTimer = 0;
  let recentCacheIds = null; // cached top RECENT inactive IDs, invalidated only on structural changes
  let snapshotCache = { rev: -1, data: null };

  const invalidateRecent = () => {
    recentCacheIds = null;
  };

  const getRecentInactive = (activeIds) => {
    if (!recentCacheIds) {
      const top = [];
      for (const d of manager.items.values()) {
        if (ACTIVE.has(d.r.status)) continue;
        const ts = d.r.completedAt || d.r.addedAt || 0;
        if (top.length < RECENT * 2) {
          top.push({ id: d.id, ts });
          if (top.length === RECENT * 2) top.sort((a, b) => b.ts - a.ts);
        } else if (ts > top[top.length - 1].ts) {
          top[top.length - 1] = { id: d.id, ts };
          for (let i = top.length - 1; i > 0 && top[i].ts > top[i - 1].ts; i--) {
            [top[i], top[i - 1]] = [top[i - 1], top[i]];
          }
        }
      }
      if (top.length < RECENT * 2) top.sort((a, b) => b.ts - a.ts);
      recentCacheIds = top.map((x) => x.id);
    }
    const rest = [];
    for (const id of recentCacheIds) {
      if (rest.length >= RECENT) break;
      if (activeIds.has(id)) continue;
      const d = manager.items.get(id);
      if (!d || ACTIVE.has(d.r.status)) continue;
      rest.push(summary(manager.view(d)));
    }
    return rest;
  };

  const buildDownloadsSnapshot = () => {
    if (snapshotCache.rev === rev && snapshotCache.data) return snapshotCache.data;
    const active = [];
    const activeIds = new Set();
    for (const d of manager._active) {
      if (!d.running && !ACTIVE.has(d.r.status)) continue;
      activeIds.add(d.id);
      active.push(summary(manager.view(d)));
    }
    const rest = getRecentInactive(activeIds);
    const data = {
      rev,
      stats: stats(),
      throttle: manager.getThrottleState ? normalizeThrottleState(manager.getThrottleState()) : null,
      items: [...active, ...rest],
    };
    snapshotCache = { rev, data };
    return data;
  };

  const pushSse = (event, data) => {
    if (!sseClients.size) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed || (res.writableLength || 0) > SSE_MAX_BUFFERED_BYTES) {
        sseClients.delete(res);
        try {
          res.end();
        } catch {} // dropping slow or disconnected SSE client
        continue;
      }
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const scheduleSseDownloads = () => {
    if (!sseClients.size || sseFlushTimer) return;
    sseFlushTimer = setTimeout(() => {
      sseFlushTimer = 0;
      pushSse('downloads', buildDownloadsSnapshot());
    }, 150);
    sseFlushTimer.unref?.();
  };

  const onThrottle = (state) => {
    rev++;
    snapshotCache.rev = -1;
    for (const w of [...waiters]) w();
    pushSse('throttle', normalizeThrottleState(state));
  };
  const onProfiles = (data) => pushSse('profiles', data);
  const onBrowserFallback = (data) => pushSse('browser-fallback', data);
  const onRefreshBatch = (data) => pushSse('refresh-batch', data);

  const changedStructural = () => {
    invalidateRecent();
    changedProgress();
  };
  const changedProgress = () => {
    rev++;
    snapshotCache.rev = -1;
    for (const w of [...waiters]) w();
    scheduleSseDownloads();
  };
  let listeningChanges = false;
  let listeningSse = false;
  const syncListeners = () => {
    const needChanges = waiters.size > 0 || sseClients.size > 0;
    if (needChanges !== listeningChanges) {
      listeningChanges = needChanges;
      if (!needChanges) invalidateRecent();
      STRUCTURAL_CHANGES.forEach((ev) => (needChanges ? manager.on(ev, changedStructural) : manager.off(ev, changedStructural)));
      if (needChanges) manager.on('progress', changedProgress);
      else manager.off('progress', changedProgress);
    }
    const needSse = sseClients.size > 0;
    if (needSse !== listeningSse) {
      listeningSse = needSse;
      const fn = needSse ? 'on' : 'off';
      manager[fn]('throttle', onThrottle);
      manager[fn]('profiles', onProfiles);
      manager[fn]('browser-fallback', onBrowserFallback);
      manager[fn]('refresh-batch', onRefreshBatch);
    }
  };
  function waitForChange(ms, signal) {
    if (waiters.size >= MAX_WAITERS || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        waiters.delete(done);
        syncListeners();
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done);
      waiters.add(done);
      syncListeners();
    });
  }

  function stats() {
    let active = 0;
    let speed = 0;
    let size = 0;
    let done = 0;
    for (const d of manager._active) {
      if (!d.running) continue;
      active++;
      speed += d.speed || 0;
      if (d.r.size > 0) {
        size += d.r.size;
        done += d.r.downloaded || 0;
      }
    }
    return { active, speed: Math.round(speed), progress: size > 0 ? Math.min(1, done / size) : null };
  }

  return {
    // Unpaired callers learn only that the app is here and which version it is.
    ping: ({ paired }) => {
      // bundledExtension: the extension version this app ships, so an older copy can say so.
      const base = { app: 'rea-dm', version: ui.version, bundledExtension: ui.bundledExtension || '' };
      if (!paired) return base;
      const s = manager.settings;
      return {
        ...base,
        capabilities: CAPABILITIES,
        stats: stats(),
        throttle: manager.getThrottleState ? normalizeThrottleState(manager.getThrottleState()) : null,
        queues: queueList(),
        capture: {
          captureEnabled: s.captureEnabled,
          captureExts: s.captureExts,
          captureMinSizeKB: s.captureMinSizeKB,
          captureSkipSites: s.captureSkipSites,
          mediaButton: s.mediaButton,
          mediaUseCookies: s.mediaUseCookies,
          siteRules: s.siteRules || [],
        },
      };
    },

    skipSite: async ({ host, skip }) => {
      const cur = new Set((manager.settings.captureSkipSites || []).map((x) => x.toLowerCase()));
      if (skip) cur.add(host);
      else cur.delete(host);
      manager.updateSettings({ captureSkipSites: [...cur] });
      return { ok: true, captureSkipSites: manager.settings.captureSkipSites };
    },

    siteRule: async ({ host, queueId, quality, maxConnections, maxConcurrent, captureExts, saveDir, category, remove }) => {
      const existing = (manager.settings.siteRules || []).find((r) => r.site === host);
      const rest = (manager.settings.siteRules || []).filter((r) => r.site !== host);
      const nextConn = maxConnections !== undefined ? maxConnections : existing?.maxConnections || 0;
      const nextConc = maxConcurrent !== undefined ? maxConcurrent : existing?.maxConcurrent || 0;
      const nextExts = captureExts !== undefined ? captureExts : existing?.captureExts || [];
      const nextSaveDir = saveDir !== undefined ? String(saveDir || '').trim() : existing?.saveDir || '';
      const nextCategory = category !== undefined ? String(category || '').trim() : existing?.category || '';
      if (!remove && (queueId || quality || nextConn > 0 || nextConc > 0 || nextExts.length || nextSaveDir || nextCategory)) {
        if (queueId && !queueList().some((q) => q.id === queueId)) throw new Error('No such queue');
        rest.push({
          site: host,
          queueId,
          quality,
          ...(nextConn > 0 ? { maxConnections: nextConn } : {}),
          ...(nextConc > 0 ? { maxConcurrent: nextConc } : {}),
          ...(nextExts.length ? { captureExts: nextExts } : {}),
          ...(nextSaveDir ? { saveDir: nextSaveDir } : {}),
          ...(nextCategory ? { category: nextCategory } : {}),
        });
      }
      manager.updateSettings({ siteRules: rest });
      return { ok: true, siteRules: manager.settings.siteRules };
    },

    add: async (item) => {
      if (!item.url) throw new Error('url required');
      const { ask, force, pageUrl, ...input } = item;
      if (!force) {
        const dup = manager.findSameFile(input.url, input.size).sort((a, b) => b.addedAt - a.addedAt)[0];
        if (dup) return { ok: false, duplicate: summary(dup) };
      }
      const rule = siteRuleFor(manager.settings.siteRules, pageUrl, input.referer, input.url);
      const full = { ...input, sourcePage: pageUrl || input.referer || '' };
      if (rule?.queueId) full.queueId = rule.queueId;
      if (ask || manager.settings.showAddDialog) {
        ui.showWindow();
        ui.emit('capture', { ...full, source: 'browser' });
        return { ok: true, dialog: true };
      }
      const v = manager.add({ ...full, start: rule?.queueId ? 'later' : 'now' });
      return { ok: true, id: v.id, filename: v.filename };
    },

    // A video or stream found by the extension. Plain files go through the normal
    // file-info dialog; pages and HLS/DASH manifests go to yt-dlp.
    media: async (p) => {
      const url = p.kind === 'file' ? p.mediaUrl : p.mediaUrl || p.pageUrl;
      if (typeof url !== 'string' || !/^https?:/i.test(url)) throw new Error('http(s) url required');
      const rule = siteRuleFor(manager.settings.siteRules, p.pageUrl, url);
      ui.showWindow();
      if (p.kind === 'file') {
        ui.emit('capture', { url, referer: p.referer, cookies: p.cookies, userAgent: p.userAgent, sourcePage: p.pageUrl || '', queueId: (typeof p.queueId === 'string' && p.queueId) || rule?.queueId || undefined, source: 'browser' });
      } else {
        ui.emit('media', {
          url,
          pageUrl: typeof p.pageUrl === 'string' ? p.pageUrl : '',
          title: typeof p.title === 'string' ? p.title.slice(0, 500) : '',
          kind: ['page', 'hls', 'dash'].includes(p.kind) ? p.kind : 'page',
          referer: p.referer || p.pageUrl || '',
          userAgent: p.userAgent || '',
          cookieList: Array.isArray(p.cookieList) ? p.cookieList.slice(0, 300) : null,
          quality: (typeof p.quality === 'string' && p.quality) || rule?.quality || '',
          queueId: (typeof p.queueId === 'string' && p.queueId) || rule?.queueId || '',
          subtitles: Array.isArray(p.subtitles)
            ? p.subtitles
                .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
                .slice(0, 6)
                .map((s) => ({ url: s.url.slice(0, 8192), label: String(s.label || '').slice(0, 80) }))
            : [],
        });
      }
      return { ok: true };
    },

    links: async (payload) => {
      if (payload.direct) {
        const qid = payload.queueId && queueList().some((q) => q.id === payload.queueId) ? payload.queueId : 'main';
        const batch = (payload.links || []).map((l) => {
          let host = '';
          try {
            host = new URL(l.url).host;
          } catch {} // not a URL: no per-host cookie lookup
          return {
            url: l.url,
            description: l.text || '',
            referer: payload.referer || '',
            sourcePage: payload.referer || '',
            cookies: payload.cookieMap?.[host] || '',
            userAgent: payload.userAgent || '',
            queueId: qid,
            start: 'later',
          };
        });
        const added = manager.addItems(batch);
        if (payload.startNow && added.length) manager.startQueue(qid);
        return { ok: true, count: added.length, direct: true };
      }
      ui.showWindow();
      ui.emit('links', payload);
      return { ok: true, count: payload.links.length };
    },

    // Active downloads first, then the most recent finished or failed ones.
    /** since: the rev the caller has; wait: how long to hold the answer for a change (ms). */
    downloads: async ({ since, wait = 0, signal } = {}) => {
      if (since === rev && wait > 0) await waitForChange(Math.min(wait, WAIT_MAX_MS), signal);
      return buildDownloadsSnapshot();
    },

    /** Live Server-Sent Events stream pushing downloads, throttle, profiles, and browser commands. */
    events: ({ req, res }) =>
      new Promise((resolve) => {
        if (sseClients.size >= MAX_WAITERS) {
          res.end();
          return resolve();
        }
        sseClients.add(res);
        syncListeners();
        try {
          res.write(`event: downloads\ndata: ${JSON.stringify(buildDownloadsSnapshot())}\n\n`);
        } catch {} // client closed before initial frame
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            cleanup();
          }
        }, 20000);
        keepAlive.unref?.();
        let closed = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepAlive);
          sseClients.delete(res);
          syncListeners();
          resolve();
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
      }),

    getProfiles: async () => (manager.exportSiteProfiles ? manager.exportSiteProfiles() : { version: 1, profiles: [] }),
    importProfiles: async ({ profiles }) => (manager.importSiteProfiles ? manager.importSiteProfiles(profiles) : { ok: false, count: 0 }),

    control: async ({ id, action }) => {
      const d = manager.get(id); // throws for an unknown id
      switch (action) {
        case 'pause':
          manager.pause(id);
          break;
        case 'resume':
        case 'retry':
          manager.start(id);
          break;
        case 'open':
          if (d.r.status !== 'completed') throw new Error('Not finished yet');
          await ui.openFile(id);
          break;
        case 'folder':
          await ui.showInFolder(id);
          break;
        case 'show':
          ui.showWindow();
          ui.emit('select', id);
          break;
        case 'remove':
          await manager.remove([id], { deleteFiles: false });
          return { ok: true, removed: id };
        case 'undo': {
          // Only right after the hand-off. A small file may already be finished by
          // then: Undo still means "I wanted it in the browser", so its copy goes too.
          if (now() - d.r.addedAt > UNDO_MS) throw new Error('Too late to undo');
          const { url, referer } = d.r;
          await manager.remove([id], { deleteFiles: true });
          return { ok: true, url, referer };
        }
      }
      return { ok: true, item: summary(manager.view(manager.get(id))) };
    },

    appAction: async ({ action, limitKB = 0, durationMin = 0 }) => {
      switch (action) {
        case 'focus':
          ui.showWindow();
          return { ok: true };
        case 'pauseAll':
          manager.pauseAll();
          return { ok: true };
        case 'resumeAll': {
          let started = 0;
          for (const d of manager.items.values()) {
            if (!d.running && (d.r.status === 'paused' || d.r.status === 'error')) {
              d.start();
              started++;
            }
          }
          return { ok: true, started };
        }
        case 'throttle': {
          const state = manager.setTemporaryThrottle(limitKB, durationMin);
          changedProgress();
          return { ok: true, throttle: state };
        }
      }
      throw new Error('Unknown app action');
    },

    refresh: async ({ id, ...fresh }) => ({ ok: true, item: summary(manager.refreshAddress(id, fresh)) }),
  };
}

module.exports = { createCaptureHandlers, siteRuleFor, summary, UNDO_MS, WAIT_MAX_MS };
