'use strict';

/* global h, $, $$, fmt, toast, modal, confirmBox, contextMenu, field, changedSettings, svgIcon, announce */

// IPC errors arrive as "Error invoking remote method 'rdm:call': Error: msg"; keep only msg.
const api = {
  call: (...args) =>
    window.rdm.call(...args).catch((e) => {
      throw new Error(String(e.message).replace(/^Error invoking remote method '[^']+': (Error(?: \[[^\]]+\])?: )?/, ''));
    }),
  on: window.rdm.on,
};
const savedUi = (() => {
  try {
    return JSON.parse(localStorage.getItem('rea-ui') || '{}');
  } catch {
    return {};
  }
})();
const S = {
  items: new Map(),
  activeIds: new Set(),
  byQueue: new Map(),
  settings: null,
  queues: [],
  throttle: null,
  filter: savedUi.filter || { kind: 'all' },
  search: '',
  sort: savedUi.sort || { key: 'addedAt', dir: -1 },
  selected: new Set(),
  anchor: null,
  sidebarCollapsed: !!savedUi.sidebarCollapsed,
  detailsClosed: !!savedUi.detailsClosed,
  detailsHeight: Number(savedUi.detailsHeight) || 0,
  detailsTab: savedUi.detailsTab || 'overview',
  colWidths: savedUi.colWidths || null,
  hiddenCols: Array.isArray(savedUi.hiddenCols) ? savedUi.hiddenCols : [],
  recentDirs: Array.isArray(savedUi.recentDirs) ? savedUi.recentDirs.slice(0, 8) : [],
  optionsTab: savedUi.optionsTab || 'General',
  mediaPref: savedUi.mediaPref || null,
  revision: 0,
  sidebarRev: 0,
};

const speedHistory = new Map(); // id -> number[] (last 60 speed samples)
const totalSpeedHistory = []; // aggregate speed samples for status-bar sparkline
const canvasSizes = new WeakMap(); // canvas -> { w, h } cached by ResizeObserver
const canvasRO = typeof ResizeObserver === 'function'
  ? new ResizeObserver((entries) => {
      for (const e of entries) {
        const box = e.contentRect;
        if (box.width > 0 && box.height > 0) canvasSizes.set(e.target, { w: box.width, h: box.height });
      }
    })
  : null;
let segHoverX = null;

const observedCanvases = new Set();
function observeCanvas(c) {
  if (!c || !canvasRO) return;
  canvasRO.observe(c);
  observedCanvases.add(c);
}

function unobserveDetachedCanvases() {
  if (!canvasRO) return;
  for (const c of observedCanvases) {
    if (!c.isConnected) {
      canvasRO.unobserve(c);
      observedCanvases.delete(c);
    }
  }
}

function canvasMetrics(c) {
  const cached = canvasSizes.get(c);
  if (cached && cached.w > 0 && cached.h > 0) return cached;
  const w = c.clientWidth;
  const hgt = c.clientHeight;
  if (w > 0 && hgt > 0) canvasSizes.set(c, { w, h: hgt });
  return { w, h: hgt };
}

function rememberDir(dir) {
  const clean = String(dir || '').trim();
  if (!clean) return;
  const next = [clean, ...S.recentDirs.filter((d) => d.toLowerCase() !== clean.toLowerCase())].slice(0, 8);
  S.recentDirs = next;
  saveUi();
}

const ACTIVE = new Set(['downloading', 'connecting']);
const ARCHIVE_RE = /\.(zip|tar|tgz|tar\.gz|tar\.bz2|tar\.xz|7z|rar|zst|tar\.zst)$/i;
const extOf = (name) => ((/\.([a-z0-9]{1,6})$/i.exec(name || '') || [])[1] || '').toLowerCase();
const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};
let listMemo = null;
let lastFilteredCount = 0;
let cachedRowHeight = 35;
let cachedThemeColors = { progressBg: '#262b36', pageBg: '#14161b', accent: '#2f80ed', ok: '#3dd68c', warn: '#f2b84b', muted: '#8b93a5' };

let saveUiTimer = 0;
let lastSavedUiJson = '';
function saveUi() {
  clearTimeout(saveUiTimer);
  saveUiTimer = setTimeout(() => {
    saveUiTimer = 0;
    try {
      const json = JSON.stringify({
        filter: S.filter,
        sort: S.sort,
        sidebarCollapsed: S.sidebarCollapsed,
        detailsClosed: S.detailsClosed,
        detailsHeight: S.detailsHeight || 0,
        detailsTab: S.detailsTab || 'overview',
        colWidths: S.colWidths || null,
        hiddenCols: S.hiddenCols || [],
        recentDirs: S.recentDirs || [],
        optionsTab: S.optionsTab,
        mediaPref: S.mediaPref || null,
      });
      if (json === lastSavedUiJson) return;
      lastSavedUiJson = json;
      localStorage.setItem('rea-ui', json);
    } catch {} // storage full or disabled: the view just is not remembered
  }, 150);
}

function ensureSearchIndex(v) {
  if (v._searchText === undefined) {
    const tags = Array.isArray(v.tags) ? v.tags.map((t) => String(t).toLowerCase()) : [];
    v._tags = tags;
    v._searchText = `${v.filename || ''} ${v.url || ''} ${v.description || ''} ${v.referer || ''} ${tags.join(' ')}`.toLowerCase();
    v._ext = extOf(v.filename);
    v._host = hostOf(v.url);
  }
}

function syncQueueIndex(id, prevQ, nextQ) {
  if (prevQ === nextQ) return;
  if (prevQ) {
    const set = S.byQueue.get(prevQ);
    if (set) {
      set.delete(id);
      if (!set.size) S.byQueue.delete(prevQ);
    }
  }
  if (nextQ) {
    let set = S.byQueue.get(nextQ);
    if (!set) S.byQueue.set(nextQ, (set = new Set()));
    set.add(id);
  }
}

function putItem(v, { structural = true } = {}) {
  const prev = S.items.get(v.id);
  // Lazily build search tokens on first search so startup & bulk updates skip N URL parses.
  v._searchText = undefined;
  S.items.set(v.id, v);
  syncQueueIndex(v.id, prev?.queueId || '', v.queueId || '');
  if (ACTIVE.has(v.status)) S.activeIds.add(v.id);
  else S.activeIds.delete(v.id);
  S.revision++;
  if (
    structural &&
    (!prev || prev.status !== v.status || prev.category !== v.category || prev.queueId !== v.queueId)
  ) {
    S.sidebarRev++;
  }
  listMemo = null;
}

// Fast 1 Hz progress merge: mutates only volatile telemetry fields in place without
// invalidating listMemo, reparsing URLs, or triggering O(N log N) sorts on static views.
function patchProgress(deltas) {
  let structuralChanged = false;
  for (const p of deltas) {
    const cur = S.items.get(p.id);
    if (!cur) {
      putItem(p, { structural: false });
      structuralChanged = true;
      continue;
    }
    if (cur.status !== p.status) structuralChanged = true;
    cur.status = p.status;
    cur.phase = p.phase;
    cur.size = p.size;
    cur.downloaded = p.downloaded;
    cur.speed = p.speed;
    cur.activeConnections = p.activeConnections;
    cur.retry = p.retry;
    cur.segments = p.segments;
    if (ACTIVE.has(cur.status)) S.activeIds.add(cur.id);
    else S.activeIds.delete(cur.id);
  }
  if (structuralChanged) {
    S.revision++;
    listMemo = null;
  }
}

function invalidateList({ sidebar = false } = {}) {
  S.revision++;
  if (sidebar) S.sidebarRev++;
  listMemo = null;
}

function applyAppearance(settings = S.settings || {}) {
  const requested = settings.theme || 'dark';
  const theme = requested === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : requested;
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.density = settings.density || 'comfortable';
  const css = getComputedStyle(document.documentElement);
  cachedRowHeight = parseFloat(css.getPropertyValue('--row-height')) || 35;
  cachedThemeColors = {
    progressBg: css.getPropertyValue('--progress-bg').trim() || '#262b36',
    pageBg: css.getPropertyValue('--bg').trim() || '#14161b',
    accent: css.getPropertyValue('--accent').trim() || '#2f80ed',
    ok: css.getPropertyValue('--ok').trim() || '#3dd68c',
    warn: css.getPropertyValue('--warn').trim() || '#f2b84b',
    muted: css.getPropertyValue('--muted').trim() || '#8b93a5',
  };
  $('.body')?.classList.toggle('sidebar-collapsed', !!S.sidebarCollapsed);
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
  if (S.settings?.theme === 'system') {
    applyAppearance();
    render();
  }
});

// ---------- derived values ----------

function eta(v) {
  return v.size > 0 && v.speed > 0 ? (v.size - v.downloaded) / v.speed : Infinity;
}

function queueRunning(id) {
  return S.queues.some((q) => q.id === id && q.running);
}

function statusText(v) {
  switch (v.status) {
    case 'completed':
      return 'Complete';
    case 'connecting':
      if (v.retry) {
        const left = Math.max(0, Math.ceil((v.retry.nextAt - Date.now()) / 1000));
        return `Retrying ${v.retry.attempt}/${v.retry.max}${left > 0 ? ` (${left}s)` : ''}…`;
      }
      return 'Connecting…';
    case 'downloading':
      if (v.phase === 'merging') return 'Merging…';
      if (v.retry) {
        const left = Math.max(0, Math.ceil((v.retry.nextAt - Date.now()) / 1000));
        return `Retrying ${v.retry.attempt}/${v.retry.max}${left > 0 ? ` (${left}s)` : ''}…`;
      }
      return v.size > 0 ? `${((v.downloaded / v.size) * 100).toFixed(1)}%` : fmt.bytes(v.downloaded);
    case 'error':
      return 'Error: ' + (v.error || 'failed');
    default:
      if (v.queueId && queueRunning(v.queueId)) return 'Queued';
      if (v.downloaded > 0 && v.size > 0) return `Paused ${((v.downloaded / v.size) * 100).toFixed(1)}%`;
      return v.queueId ? 'In queue' : 'Stopped';
  }
}

function progressFrac(v) {
  if (v.status === 'completed') return 1;
  return v.size > 0 ? Math.min(1, v.downloaded / v.size) : 0;
}

function parseSizeFilter(raw) {
  const m = /^(>=|<=|>|<)?(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g|tb|t)?$/i.exec(raw);
  if (!m) return null;
  const op = m[1] || '>=';
  const val = parseFloat(m[2]);
  const unit = (m[3] || 'b').toLowerCase();
  const mult = unit.startsWith('t') ? 1024 ** 4 : unit.startsWith('g') ? 1024 ** 3 : unit.startsWith('m') ? 1024 ** 2 : unit.startsWith('k') ? 1024 : 1;
  return { op, bytes: val * mult };
}

function tokenizeSearch(raw) {
  const out = [];
  const re = /(-?"[^"]+"|\S+)/g;
  let m;
  while ((m = re.exec(raw))) {
    let tok = m[1];
    const neg = tok.startsWith('-') && tok.length > 1;
    if (neg) tok = tok.slice(1);
    if (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2) tok = tok.slice(1, -1);
    if (tok) out.push({ tok: tok.toLowerCase(), neg });
  }
  return out;
}

function parseSearch(raw) {
  const tokens = tokenizeSearch(String(raw || '').trim());
  const emptyBucket = () => ({ ext: [], site: [], status: [], size: [], queue: [], cat: [], tag: [], added: [], text: [] });
  const filters = emptyBucket();
  const exclude = emptyBucket();
  for (const { tok: t, neg } of tokens) {
    const bucket = neg ? exclude : filters;
    if (t.startsWith('ext:') && t.length > 4) bucket.ext.push(t.slice(4).replace(/^\./, ''));
    else if (t.startsWith('site:') && t.length > 5) bucket.site.push(t.slice(5));
    else if (t.startsWith('status:') && t.length > 7) bucket.status.push(t.slice(7));
    else if (t.startsWith('size:') && t.length > 5) {
      const sf = parseSizeFilter(t.slice(5));
      if (sf) bucket.size.push(sf);
      else bucket.text.push(t);
    } else if (t.startsWith('queue:') && t.length > 6) bucket.queue.push(t.slice(6));
    else if (t.startsWith('cat:') && t.length > 4) bucket.cat.push(t.slice(4));
    else if (t.startsWith('tag:') && t.length > 4) bucket.tag.push(t.slice(4));
    else if (t.startsWith('added:') && t.length > 6) bucket.added.push(t.slice(6));
    else bucket.text.push(t);
  }
  filters.exclude = exclude;
  return filters;
}

function matchesAddedFilter(addedAt, key) {
  if (!(addedAt > 0)) return false;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (key === 'today') return addedAt >= startOfToday;
  if (key === 'yesterday') return addedAt >= startOfToday - 86400000 && addedAt < startOfToday;
  if (key === 'week' || key === '7d') return addedAt >= Date.now() - 7 * 86400000;
  if (key === 'month' || key === '30d') return addedAt >= Date.now() - 30 * 86400000;
  return true;
}

function matchesSearch(v, parsed) {
  ensureSearchIndex(v);
  const checkSize = (sf) => {
    if (!(v.size >= 0)) return false;
    if (sf.op === '>') return v.size > sf.bytes;
    if (sf.op === '>=') return v.size >= sf.bytes;
    if (sf.op === '<') return v.size < sf.bytes;
    if (sf.op === '<=') return v.size <= sf.bytes;
    return false;
  };
  const statusMatches = (s) => {
    const st = v.status === 'error' ? 'failed' : v.status;
    return v.status.includes(s) || st.includes(s);
  };
  const queueHay = () => {
    const q = S.queues.find((x) => x.id === v.queueId);
    return `${v.queueId || ''} ${q?.name || ''}`.toLowerCase();
  };
  const catHay = () => {
    const c = S.settings?.categories?.find((x) => x.id === v.category);
    return `${v.category || ''} ${c?.name || ''}`.toLowerCase();
  };

  if (parsed.ext.length && !parsed.ext.includes(v._ext || '')) return false;
  if (parsed.site.length && !parsed.site.some((s) => (v._host || '').includes(s))) return false;
  if (parsed.status.length && !parsed.status.some(statusMatches)) return false;
  if (parsed.size.length && !parsed.size.every(checkSize)) return false;
  if (parsed.queue.length) {
    const hay = queueHay();
    if (!parsed.queue.some((qt) => hay.includes(qt))) return false;
  }
  if (parsed.cat.length) {
    const hay = catHay();
    if (!parsed.cat.some((ct) => hay.includes(ct))) return false;
  }
  if (parsed.tag?.length && !parsed.tag.every((tg) => (v._tags || []).some((x) => x.includes(tg)))) return false;
  if (parsed.added?.length && !parsed.added.some((ad) => matchesAddedFilter(v.addedAt, ad))) return false;
  for (const t of parsed.text) {
    if (!(v._searchText || '').includes(t)) return false;
  }

  const ex = parsed.exclude;
  if (ex) {
    if (ex.ext.length && ex.ext.includes(v._ext || '')) return false;
    if (ex.site.length && ex.site.some((s) => (v._host || '').includes(s))) return false;
    if (ex.status.length && ex.status.some(statusMatches)) return false;
    if (ex.size.length && ex.size.some(checkSize)) return false;
    if (ex.queue.length) {
      const hay = queueHay();
      if (ex.queue.some((qt) => hay.includes(qt))) return false;
    }
    if (ex.cat.length) {
      const hay = catHay();
      if (ex.cat.some((ct) => hay.includes(ct))) return false;
    }
    if (ex.tag?.length && ex.tag.some((tg) => (v._tags || []).some((x) => x.includes(tg)))) return false;
    if (ex.added?.length && ex.added.some((ad) => matchesAddedFilter(v.addedAt, ad))) return false;
    for (const t of ex.text) {
      if ((v._searchText || '').includes(t)) return false;
    }
  }
  return true;
}

function visibleItems() {
  const f = S.filter;
  const q = S.search.trim().toLowerCase();
  const memoKey = `${S.revision}\0${f.kind}\0${f.id || ''}\0${q}\0${S.sort.key}\0${S.sort.dir}`;
  if (listMemo?.key === memoKey) return listMemo.value;
  const parsed = q ? parseSearch(q) : null;
  let list = [...S.items.values()].filter((v) => {
    if (f.kind === 'unfinished' && v.status === 'completed') return false;
    if (f.kind === 'finished' && v.status !== 'completed') return false;
    if (f.kind === 'active' && !ACTIVE.has(v.status)) return false;
    if (f.kind === 'failed' && v.status !== 'error') return false;
    if (f.kind === 'cat' && v.category !== f.id) return false;
    if (f.kind === 'queue' && v.queueId !== f.id) return false;
    if (parsed && !matchesSearch(v, parsed)) return false;
    return true;
  });
  const { key, dir } = S.sort;
  const val = (v) =>
    key === 'eta' ? eta(v) : key === 'status' ? progressFrac(v) + (ACTIVE.has(v.status) ? 1 : 0) : key === 'filename' ? v.filename.toLowerCase() : v[key] ?? 0;
  list.sort((a, b) => {
    if (f.kind === 'queue' && key === 'addedAt' && dir === -1) {
      const pDiff = (b.priority || 0) - (a.priority || 0);
      if (pDiff) return pDiff;
      return (a.queueOrder ?? a.addedAt) - (b.queueOrder ?? b.addedAt);
    }
    const x = val(a);
    const y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
  listMemo = { key: memoKey, value: list };
  lastFilteredCount = list.length;
  return list;
}

// ---------- rendering ----------

const rowCache = new Map(); // id -> { tr, icon, prio, name, size, prog, bar, status, speed, eta, date }
const ROW_CACHE_LIMIT = 300;
const LIVE_SORTS = new Set(['speed', 'eta', 'status', 'size']);
let lastRenderedSliceKey = '';
let lastSidebarKey = '';
let lastLiveSortAt = 0;

let renderQueued = false;
let progressQueued = false;
const pendingProgress = new Set();

function renderSortHeaders() {
  $$('thead th').forEach((th) => {
    const sorted = th.dataset.sort === S.sort.key;
    th.classList.toggle('sorted', sorted);
    th.classList.toggle('asc', S.sort.dir > 0);
    th.setAttribute('aria-sort', sorted ? (S.sort.dir > 0 ? 'ascending' : 'descending') : 'none');
  });
}

function render() {
  pendingProgress.clear();
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    progressQueued = false;
    renderViewBar();
    renderList();
    renderSortHeaders();
    renderSidebar();
    renderDetails();
    renderStatus();
    renderToolbar();
  });
}

// Fast path for 1 Hz progress ticks: touch only active rows, the status bar,
// and live fields in the details pane instead of rebuilding the whole page.
function renderProgress(items) {
  for (const v of items) pendingProgress.add(v.id);
  if (renderQueued || progressQueued) return;
  progressQueued = true;
  requestAnimationFrame(() => {
    progressQueued = false;
    if (renderQueued) return;
    const ids = [...pendingProgress];
    pendingProgress.clear();
    const now = Date.now();
    if (LIVE_SORTS.has(S.sort.key) && now - lastLiveSortAt >= 2000) {
      lastLiveSortAt = now;
      listMemo = null;
      renderList();
    } else {
      for (const id of ids) {
        const entry = rowCache.get(id);
        const v = S.items.get(id);
        if (entry && v) updateRow(entry, v);
      }
    }
    renderStatus();
    if (S.filter.kind === 'queue') updateQueueViewBarMeta();
    const pane = $('#details');
    if (!pane.hidden && ids.includes(pane.dataset.id)) {
      const v = S.items.get(pane.dataset.id);
      if (v) updateDetailsLive(v);
    }
  });
}

function fileIcon(v) {
  const ext = extOf(v.filename);
  return h('span', { class: `ficon ${v.category || ''}`, text: ext.slice(0, 4) || '?' });
}

const ROW_ICON_PATHS = {
  open: ['M14 5h5v5', 'M10 14L19 5', 'M19 13v6H5V5h6'],
  pause: ['M8 5v14', 'M16 5v14'],
  retry: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'],
  play: ['M7 5l12 7-12 7z'],
  folder: ['M3 6h6l2 2h10v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
};

function createRow(v) {
  const icon = h('span');
  const prio = h('span', { class: 'prio-badge', hidden: true });
  const name = h('span', { class: 'fname' });
  const mediaBadge = h('span', { class: 'media-badge', hidden: true });
  const chkPill = h('span', { class: 'chk-pill', hidden: true });
  const primaryAct = h('button', {
    class: 'row-act',
    type: 'button',
    tabIndex: -1,
    onMousedown: (e) => e.stopPropagation(),
    onClick: (e) => {
      e.stopPropagation();
      const cur = S.items.get(tr.dataset.id);
      if (!cur) return;
      if (cur.status === 'completed') api.call('openFile', cur.id);
      else if (ACTIVE.has(cur.status)) api.call('pause', [cur.id]);
      else api.call('start', [cur.id]);
    },
  });
  const folderAct = h(
    'button',
    {
      class: 'row-act',
      type: 'button',
      tabIndex: -1,
      title: 'Show in folder',
      'aria-label': 'Show in folder',
      onMousedown: (e) => e.stopPropagation(),
      onClick: (e) => {
        e.stopPropagation();
        api.call('showInFolder', tr.dataset.id);
      },
    },
    svgIcon(ROW_ICON_PATHS.folder)
  );
  const acts = h('span', { class: 'row-acts' }, primaryAct, folderAct);
  const size = h('td', { class: 'num' });
  const bar = h('i');
  const status = h('b');
  const prog = h('div', {}, bar, status);
  const speed = h('td', { class: 'num' });
  const etaTd = h('td', { class: 'num' });
  const date = h('td');
  const clearDropCls = () => tr.classList.remove('drop-above', 'drop-below');
  const canReorderTarget = (e) => {
    if (S.filter.kind !== 'queue' || !e.dataTransfer?.types?.includes('application/x-rea-ids')) return false;
    const cur = S.items.get(tr.dataset.id);
    return !!(cur && cur.queueId === S.filter.id && cur.status !== 'completed');
  };
  const tr = h(
    'tr',
    {
      'data-id': v.id,
      tabIndex: -1,
      role: 'row',
      draggable: true,
      onDragstart: (e) => {
        const curId = tr.dataset.id;
        const ids = S.selected.has(curId) ? [...S.selected] : [curId];
        e.dataTransfer.setData('application/x-rea-ids', JSON.stringify(ids));
        e.dataTransfer.effectAllowed = 'move';
      },
      onDragover: (e) => {
        if (!canReorderTarget(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const r = tr.getBoundingClientRect();
        const above = e.clientY - r.top < r.height / 2;
        tr.classList.toggle('drop-above', above);
        tr.classList.toggle('drop-below', !above);
      },
      onDragleave: clearDropCls,
      onDrop: async (e) => {
        if (!canReorderTarget(e)) return;
        const above = tr.classList.contains('drop-above');
        clearDropCls();
        const raw = e.dataTransfer?.getData('application/x-rea-ids');
        if (!raw) return;
        e.preventDefault();
        e.stopPropagation();
        let ids = [];
        try {
          ids = JSON.parse(raw);
        } catch {} // not internal drag payload
        if (ids.length !== 1 || ids[0] === tr.dataset.id) return;
        const queueMembers = visibleItems().filter((x) => x.queueId === S.filter.id && x.status !== 'completed');
        const fromIdx = queueMembers.findIndex((x) => x.id === ids[0]);
        const targetIdx = queueMembers.findIndex((x) => x.id === tr.dataset.id);
        if (fromIdx < 0 || targetIdx < 0) return;
        let dest = above ? targetIdx : targetIdx + 1;
        if (fromIdx < dest) dest--;
        await api.call('reorderQueue', S.filter.id, ids[0], dest);
      },
    },
    h('td', { class: 'name' }, icon, prio, name, mediaBadge, chkPill, acts),
    size,
    h('td', {}, prog),
    speed,
    etaTd,
    date
  );
  return { tr, icon, prio, name, mediaBadge, chkPill, primaryAct, size, prog, bar, status, speed, eta: etaTd, date, _sel: false };
}

function updateRow(entry, v) {
  const isSel = S.selected.has(v.id);
  const active = ACTIVE.has(v.status);
  const retrying = active && !!v.retry;
  const rowCls = [
    isSel ? 'selected' : '',
    retrying ? 'state-retrying' : active ? 'state-active' : v.status === 'error' ? 'state-error' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (entry.tr.className !== rowCls) entry.tr.className = rowCls;
  if (entry._sel !== isSel) {
    entry._sel = isSel;
    entry.tr.setAttribute('aria-selected', isSel ? 'true' : 'false');
    entry.tr.tabIndex = isSel ? 0 : -1;
  }
  if (entry.tr.title !== v.url) entry.tr.title = v.url;

  const ext = extOf(v.filename);
  const iconCls = `ficon ${v.category || ''}`;
  const iconText = ext.slice(0, 4) || '?';
  if (entry.icon.className !== iconCls) entry.icon.className = iconCls;
  if (entry.icon.textContent !== iconText) entry.icon.textContent = iconText;
  const p = v.priority || 0;
  if (p === 0) {
    if (!entry.prio.hidden) entry.prio.hidden = true;
  } else {
    if (entry.prio.hidden) entry.prio.hidden = false;
    const pCls = `prio-badge ${p > 0 ? 'high' : 'low'}`;
    const pTxt = p > 0 ? '↑' : '↓';
    const pTitle = p > 0 ? 'High priority' : 'Low priority';
    if (entry.prio.className !== pCls) entry.prio.className = pCls;
    if (entry.prio.textContent !== pTxt) entry.prio.textContent = pTxt;
    if (entry.prio.title !== pTitle) entry.prio.title = pTitle;
  }
  if (entry.name.textContent !== v.filename) entry.name.textContent = v.filename;
  if (v.kind === 'media' && v.format) {
    const badgeTxt = v.format.replace(/^Audio only.*/i, 'Audio').slice(0, 12);
    if (entry.mediaBadge.hidden) entry.mediaBadge.hidden = false;
    if (entry.mediaBadge.textContent !== badgeTxt) entry.mediaBadge.textContent = badgeTxt;
  } else if (!entry.mediaBadge.hidden) {
    entry.mediaBadge.hidden = true;
  }
  if (v.checksum && (v.checksum.status === 'ok' || v.checksum.status === 'mismatch')) {
    const ok = v.checksum.status === 'ok';
    const cCls = `chk-pill ${ok ? 'ok' : 'err'}`;
    const cTxt = ok ? '✓' : '!';
    const cTitle = ok
      ? `Checksum verified (${String(v.checksum.algorithm || '').toUpperCase()})`
      : `Checksum mismatch (${String(v.checksum.algorithm || '').toUpperCase()})`;
    if (entry.chkPill.hidden) entry.chkPill.hidden = false;
    if (entry.chkPill.className !== cCls) entry.chkPill.className = cCls;
    if (entry.chkPill.textContent !== cTxt) entry.chkPill.textContent = cTxt;
    if (entry.chkPill.title !== cTitle) entry.chkPill.title = cTitle;
  } else if (!entry.chkPill.hidden) {
    entry.chkPill.hidden = true;
  }
  const actKind = v.status === 'completed' ? 'open' : active ? 'pause' : v.status === 'error' ? 'retry' : 'play';
  const actTitle = v.status === 'completed' ? 'Open file' : active ? 'Pause' : v.status === 'error' ? 'Retry' : 'Resume';
  if (entry._actKind !== actKind) {
    entry._actKind = actKind;
    entry.primaryAct.replaceChildren(svgIcon(ROW_ICON_PATHS[actKind]));
  }
  if (entry.primaryAct.title !== actTitle) {
    entry.primaryAct.title = actTitle;
    entry.primaryAct.setAttribute('aria-label', actTitle);
  }

  const sizeText = fmt.bytes(v.size);
  if (entry.size.textContent !== sizeText) entry.size.textContent = sizeText;

  const cls =
    v.status === 'completed'
      ? 'done'
      : v.status === 'error'
        ? 'error'
        : retrying
          ? 'retrying'
          : active && !(v.size > 0)
            ? 'unknown'
            : active
              ? 'active'
              : 'paused';
  const progCls = `prog ${cls}`;
  if (entry.prog.className !== progCls) entry.prog.className = progCls;
  const frac = progressFrac(v).toFixed(4);
  if (entry._lastFrac !== frac) {
    entry._lastFrac = frac;
    entry.bar.style.setProperty('--p', frac);
  }
  const st = statusText(v);
  if (entry.status.textContent !== st) entry.status.textContent = st;
  const progTitle = v.status === 'error' ? v.error || st : st;
  if (entry.prog.title !== progTitle) entry.prog.title = progTitle;

  const sp = active ? fmt.speed(v.speed) : '';
  if (entry.speed.textContent !== sp) entry.speed.textContent = sp;
  const et = active ? fmt.eta(eta(v)) : '';
  if (entry.eta.textContent !== et) entry.eta.textContent = et;
  const dt = fmt.date(v.completedAt || v.addedAt);
  if (entry.date.textContent !== dt) entry.date.textContent = dt;
}

function pruneRowCache(keepIds) {
  if (rowCache.size <= ROW_CACHE_LIMIT) return;
  for (const id of rowCache.keys()) {
    if (rowCache.size <= ROW_CACHE_LIMIT) break;
    if (!keepIds.has(id) && !S.selected.has(id)) rowCache.delete(id);
  }
}

function makeSpacerRow(px) {
  const td = h('td', { colSpan: 6 });
  td.style.height = `${px}px`;
  return h('tr', { class: 'virtual-spacer', 'aria-hidden': 'true' }, td);
}

const VIRTUAL_THRESHOLD = 80;
function renderList() {
  const allRows = visibleItems();
  const tbody = $('#rows');
  const wrap = $('#tableWrap');
  const rowHeight = cachedRowHeight || 35;
  const virtual = allRows.length > VIRTUAL_THRESHOLD;
  const overscan = 10;
  const start = virtual ? Math.max(0, Math.floor(Math.max(0, wrap.scrollTop - 32) / rowHeight) - overscan) : 0;
  const count = virtual ? Math.ceil(wrap.clientHeight / rowHeight) + overscan * 2 : allRows.length;
  const rows = allRows.slice(start, start + count);
  const bottom = allRows.length - start - rows.length;
  const sliceKey = `${start}:${bottom}:${rowHeight}:${rows.map((v) => v.id).join(',')}`;
  const visibleSet = new Set();
  const needReplace = sliceKey !== lastRenderedSliceKey;
  const nodes = needReplace ? [] : null;
  if (needReplace && start) nodes.push(makeSpacerRow(start * rowHeight));
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i];
    visibleSet.add(v.id);
    let entry = rowCache.get(v.id);
    if (!entry) {
      entry = createRow(v);
      rowCache.set(v.id, entry);
    }
    updateRow(entry, v);
    entry.tr.setAttribute('aria-rowindex', String(start + i + 2));
    if (needReplace) nodes.push(entry.tr);
  }
  if (needReplace) {
    if (bottom > 0) nodes.push(makeSpacerRow(bottom * rowHeight));
    lastRenderedSliceKey = sliceKey;
    tbody.replaceChildren(...nodes);
  }
  if (virtual) pruneRowCache(visibleSet);
  $('#list').setAttribute('aria-rowcount', String(allRows.length + 1));
  const empty = $('#empty');
  empty.hidden = allRows.length > 0;
  if (!allRows.length) {
    const icon = svg('M12 4v11M7 11l5 5 5-5M6 20h12');
    if (S.search) {
      empty.replaceChildren(icon, h('div', { text: 'No downloads match your search.' }), h('button', { class: 'btn small', text: 'Clear search', onClick: () => $('#clearSearch').click() }));
    } else if (S.filter.kind !== 'all') {
      empty.replaceChildren(icon, h('div', { text: 'No downloads in this view.' }), h('button', { class: 'btn small', text: 'Show all downloads', onClick: () => ((S.filter = { kind: 'all' }), saveUi(), render()) }));
    } else {
      empty.replaceChildren(
        icon,
        h('div', { text: 'No downloads yet. Press Add URL, paste a link (Ctrl+V), or drop a .txt URL list.' }),
        h('div', { class: 'dup-actions centered' },
          h('button', { class: 'btn small primary', text: 'Add a URL', onClick: () => act.add() }),
          h('button', { class: 'btn small', text: 'Import URLs…', onClick: () => act.importList() })
        )
      );
    }
  }
}

function buildSearchChips() {
  const raw = S.search.trim();
  if (!raw) return [];
  const tokens = raw.split(/\s+/).filter((t) => /^(ext|site|status|size|queue|cat):.+$/i.test(t));
  if (!tokens.length) return [];
  return tokens.map((tok) =>
    h(
      'span',
      { class: 'chip' },
      tok,
      h('button', {
        type: 'button',
        text: '×',
        title: `Remove filter ${tok}`,
        'aria-label': `Remove filter ${tok}`,
        onClick: () => {
          const next = S.search
            .trim()
            .split(/\s+/)
            .filter((x) => x.toLowerCase() !== tok.toLowerCase())
            .join(' ');
          S.search = next;
          $('#search').value = next;
          $('#clearSearch').hidden = !next;
          render();
        },
      })
    )
  );
}

function computeQueueMeta(q) {
  const memberIds = S.byQueue.get(q.id);
  const members = memberIds ? [...memberIds].map((id) => S.items.get(id)).filter(Boolean) : [];
  let completed = 0;
  let failed = 0;
  let speed = 0;
  let remaining = 0;
  for (const v of members) {
    if (v.status === 'completed') completed++;
    if (v.status === 'error') failed++;
    if (ACTIVE.has(v.status)) speed += v.speed || 0;
    if (v.size > 0 && v.status !== 'completed') remaining += Math.max(0, v.size - v.downloaded);
  }
  const etaSec = speed > 0 && remaining > 0 ? remaining / speed : Infinity;
  const meta = [
    q.running ? 'Running' : 'Stopped',
    `${completed}/${members.length} done`,
    failed ? `${failed} failed` : '',
    `${q.concurrent} concurrent`,
    speed > 0 ? fmt.speed(speed) : '',
    isFinite(etaSec) ? `ETA ${fmt.eta(etaSec)}` : '',
    q.nextRun ? `Next ${fmt.date(q.nextRun)}` : '',
  ].filter(Boolean).join(' · ');
  return { members, failed, meta };
}

function updateQueueViewBarMeta() {
  const bar = $('#viewBar');
  const metaEl = bar?.querySelector('.vb-meta');
  if (!metaEl || bar.hidden) return;
  const q = S.queues.find((x) => x.id === S.filter.id);
  if (!q) return;
  const { meta } = computeQueueMeta(q);
  if (metaEl.textContent !== meta) metaEl.textContent = meta;
}

function renderViewBar() {
  const bar = $('#viewBar');
  const chips = buildSearchChips();
  if (S.filter.kind === 'queue') {
    const q = S.queues.find((x) => x.id === S.filter.id);
    if (!q) {
      bar.hidden = !chips.length;
      if (chips.length) bar.replaceChildren(...chips);
      return;
    }
    const { members, failed, meta } = computeQueueMeta(q);
    bar.hidden = false;
    bar.replaceChildren(
      h('span', { class: 'vb-title' }, h('span', { class: `dot ${q.running ? 'run' : ''}` }), q.name),
      h('span', { class: 'vb-meta', text: meta }),
      ...chips,
      h(
        'div',
        { class: 'vb-actions' },
        q.running
          ? [
              h('button', { class: 'btn small', text: 'Finish current', onClick: () => api.call('finishCurrentQueueItems', q.id) }),
              h('button', { class: 'btn small', text: 'Stop', onClick: () => api.call('stopQueue', q.id) }),
            ]
          : h('button', { class: 'btn small primary', text: 'Start queue', onClick: () => api.call('startQueue', q.id) }),
        failed ? h('button', { class: 'btn small', text: `Retry failed (${failed})`, onClick: () => api.call('start', members.filter((v) => v.status === 'error').map((v) => v.id)) }) : null,
        h('button', { class: 'btn small', text: 'Schedule…', onClick: () => openScheduler(q.id) })
      )
    );
    return;
  }
  if (S.filter.kind === 'failed') {
    const failed = [...S.items.values()].filter((v) => v.status === 'error');
    if (!failed.length && !chips.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.replaceChildren(
      h('span', { class: 'vb-title', text: 'Failed downloads' }),
      h('span', { class: 'vb-meta', text: `${failed.length} download${failed.length === 1 ? '' : 's'} need attention` }),
      ...chips,
      failed.length
        ? h(
            'div',
            { class: 'vb-actions' },
            h('button', {
              class: 'btn small primary',
              text: `Retry all failed (${failed.length})`,
              onClick: () => api.call('start', failed.map((v) => v.id)),
            })
          )
        : null
    );
    return;
  }
  if (chips.length) {
    bar.hidden = false;
    bar.replaceChildren(h('span', { class: 'vb-meta', text: 'Active filters:' }), ...chips);
    return;
  }
  bar.hidden = true;
}

function sideItem(label, filter, count, icon, countClass = '') {
  const active = S.filter.kind === filter.kind && S.filter.id === filter.id;
  const choose = () => {
    S.filter = filter;
    saveUi();
    $('#tableWrap').scrollTop = 0;
    render();
  };
  const dropEnabled = filter.kind === 'cat' || filter.kind === 'queue';
  const attrs = {
    class: active ? 'active' : '',
    role: 'button',
    tabIndex: 0,
    'aria-pressed': active,
    onClick: choose,
    onKeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), choose()),
  };
  if (dropEnabled) {
    attrs.onDragover = (e) => {
      if (!e.dataTransfer?.types?.includes('application/x-rea-ids')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      e.currentTarget.classList.add('drop-target');
    };
    attrs.onDragleave = (e) => e.currentTarget.classList.remove('drop-target');
    attrs.onDrop = async (e) => {
      e.currentTarget.classList.remove('drop-target');
      const raw = e.dataTransfer?.getData('application/x-rea-ids');
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();
      let ids = [];
      try {
        ids = JSON.parse(raw);
      } catch {} // not our drag data: ignore the drop
      if (!ids.length) return;
      if (filter.kind === 'queue') {
        await moveItems(ids, filter.id);
      } else if (filter.kind === 'cat') {
        const previous = new Map();
        for (const id of ids) {
          const old = S.items.get(id)?.category || 'general';
          if (!previous.has(old)) previous.set(old, []);
          previous.get(old).push(id);
        }
        await api.call('setItems', ids, { category: filter.id });
        toast(`Moved ${ids.length} download${ids.length === 1 ? '' : 's'} to ${label}`, 'ok', {
          action: {
            label: 'Undo',
            onClick: () =>
              Promise.all([...previous].map(([old, oldIds]) => api.call('setItems', oldIds, { category: old }))).catch((err) =>
                toast(err.message, 'error')
              ),
          },
        });
      }
    };
  }
  return h('li', attrs, icon, h('span', { text: label }), count != null ? h('span', { class: `count ${countClass}`.trim(), text: count }) : null);
}

const svg = (d) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  el.append(p);
  return el;
};

function renderSidebar() {
  const qSig = S.queues.map((q) => `${q.id}:${q.name}:${q.running ? 1 : 0}:${q.nextRun || 0}:${q.stats?.completed || 0}:${q.stats?.failed || 0}`).join('|');
  const cSig = (S.settings?.categories || []).map((c) => `${c.id}:${c.name}`).join('|');
  const key = `${S.sidebarRev}\0${S.filter.kind}\0${S.filter.id || ''}\0${qSig}\0${cSig}`;
  if (key === lastSidebarKey) return;
  lastSidebarKey = key;

  const all = [...S.items.values()];
  const counts = { active: 0, unfinished: 0, finished: 0, failed: 0, categories: new Map(), queues: new Map() };
  for (const v of all) {
    if (ACTIVE.has(v.status)) counts.active++;
    if (v.status === 'completed') counts.finished++;
    else counts.unfinished++;
    if (v.status === 'error') counts.failed++;
    counts.categories.set(v.category, (counts.categories.get(v.category) || 0) + 1);
    if (v.queueId) counts.queues.set(v.queueId, (counts.queues.get(v.queueId) || 0) + 1);
  }
  $('#filters').replaceChildren(
    sideItem('All downloads', { kind: 'all' }, all.length, svg('M4 6h16M4 12h16M4 18h16')),
    sideItem('Active', { kind: 'active' }, counts.active, svg('M12 4v11M7 11l5 5 5-5'), counts.active > 0 ? 'active' : ''),
    sideItem('Unfinished', { kind: 'unfinished' }, counts.unfinished, svg('M12 7v5l3 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z')),
    sideItem('Failed', { kind: 'failed' }, counts.failed, svg('M12 8v5M12 17h.01M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20z'), counts.failed > 0 ? 'err' : ''),
    sideItem('Finished', { kind: 'finished' }, counts.finished, svg('M5 12l4 4 10-10'))
  );
  $('#categories').replaceChildren(
    ...(S.settings?.categories || []).map((c) => sideItem(c.name, { kind: 'cat', id: c.id }, counts.categories.get(c.id) || 0, svg('M3 7h6l2 2h10v10H3z')))
  );
  $('#queues').replaceChildren(
    ...S.queues.map((q) => {
      const li = sideItem(q.name, { kind: 'queue', id: q.id }, counts.queues.get(q.id) || 0, svg('M4 6h10M4 12h10M4 18h6'));
      const next = q.nextRun ? ` · Next ${fmt.date(q.nextRun)}` : '';
      const progress = q.stats?.total ? ` · ${q.stats.completed}/${q.stats.total} complete${q.stats.failed ? ` · ${q.stats.failed} failed` : ''}` : '';
      li.title = `${q.running ? 'Running' : 'Stopped'}${progress}${next}`;
      li.append(h('span', { class: `dot ${q.running ? 'run' : ''}`, title: q.running ? 'Running' : `Stopped${next}` }));
      return li;
    })
  );
}

function closePopover() {
  const pop = $('#popover');
  if (pop) pop.hidden = true;
}
document.addEventListener('mousedown', (e) => {
  const pop = $('#popover');
  if (pop && !pop.hidden && !e.target.closest('#popover') && !e.target.closest('[data-pop-trigger]')) closePopover();
});

function openLimiterMenu(x, y) {
  const pop = $('#popover');
  const s = S.settings || {};
  const th = S.throttle || {};
  const presets = [0, 512, 2048, 5120, 10240];
  const customIn = h('input', { type: 'number', min: 1, step: 64, value: s.speedLimitKB || 512, placeholder: 'KB/s' });
  const applyCustom = () => {
    const kb = Math.max(1, Math.round(+customIn.value || 0));
    api.call('updateSettings', { speedLimiterOn: true, speedLimitKB: kb });
    closePopover();
  };
  customIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCustom();
    } else if (e.key === 'Escape') {
      closePopover();
    }
  });
  const temp = th.tempThrottle && th.tempThrottle.until > Date.now() ? th.tempThrottle : null;
  const tempLeftMin = temp ? Math.max(1, Math.ceil((temp.until - Date.now()) / 60000)) : 0;
  pop.replaceChildren(
    h('div', { class: 'pop-title', text: 'Speed limiter' }),
    h(
      'div',
      { class: 'pop-presets' },
      ...presets.map((kb) => {
        const on = kb === 0 ? !s.speedLimiterOn : !!s.speedLimiterOn && s.speedLimitKB === kb;
        return h('button', {
          class: `btn small ${on ? 'primary' : ''}`,
          type: 'button',
          text: kb ? `${fmt.bytes(kb * 1024)}/s` : 'Unlimited',
          onClick: () => {
            api.call('updateSettings', { speedLimiterOn: kb > 0, ...(kb ? { speedLimitKB: kb } : {}) });
            closePopover();
          },
        });
      })
    ),
    h('div', { class: 'pop-row' }, customIn, h('span', { class: 'hint', text: 'KB/s' }), h('button', { class: 'btn small primary', type: 'button', text: 'Set', onClick: applyCustom })),
    h('div', { class: 'pop-sep' }),
    h('div', { class: 'pop-title', text: temp ? `Gentle mode (${temp.limitKB} KB/s · ${tempLeftMin}m left)` : 'Gentle mode (temporary cap)' }),
    h(
      'div',
      { class: 'pop-presets' },
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '512 KB/s · 30m',
        onClick: async () => {
          S.throttle = await api.call('setTempThrottle', 512, 30);
          renderStatus();
          renderToolbar();
          closePopover();
        },
      }),
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '2 MB/s · 1h',
        onClick: async () => {
          S.throttle = await api.call('setTempThrottle', 2048, 60);
          renderStatus();
          renderToolbar();
          closePopover();
        },
      }),
      temp
        ? h('button', {
            class: 'btn small danger',
            type: 'button',
            text: 'End',
            onClick: async () => {
              S.throttle = await api.call('setTempThrottle', 0, 0);
              renderStatus();
              renderToolbar();
              closePopover();
            },
          })
        : null
    ),
    th.scheduledActive ? h('div', { class: 'hint', text: `Scheduled limit active (${th.scheduledLimitKB} KB/s)` }) : null,
    Array.isArray(s.bandwidthProfiles) && s.bandwidthProfiles.length
      ? [
          h('div', { class: 'pop-sep' }),
          h('div', { class: 'pop-title', text: 'Bandwidth profiles' }),
          h(
            'div',
            { class: 'pop-presets' },
            ...s.bandwidthProfiles.map((p) =>
              h('button', {
                class: 'btn small',
                type: 'button',
                text: p.limitKB > 0 ? `${p.name} (${fmt.bytes(p.limitKB * 1024)}/s)` : p.name,
                onClick: async () => {
                  await api.call('applyBandwidthProfile', p.id);
                  toast(`Applied profile: ${p.name}`, 'ok');
                  closePopover();
                },
              })
            )
          ),
        ]
      : null
  );
  pop.hidden = false;
  const r = pop.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
}

function drawTotalSpark(canvas) {
  if (!canvas) return;
  const { w, h: hgt } = canvasMetrics(canvas);
  if (!w || !hgt) return;
  const dpr = devicePixelRatio || 1;
  const pw = Math.round(w * dpr);
  const ph = Math.round(hgt * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const g = canvas.getContext('2d');
  const { pageBg, accent } = cachedThemeColors;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = pageBg;
  g.fillRect(0, 0, w, hgt);
  if (!totalSpeedHistory.length) return;
  let max = 0;
  for (const v of totalSpeedHistory) if (v > max) max = v;
  if (!(max > 0)) return;
  const step = totalSpeedHistory.length > 1 ? w / (totalSpeedHistory.length - 1) : w;
  g.beginPath();
  for (let i = 0; i < totalSpeedHistory.length; i++) {
    const x = totalSpeedHistory.length > 1 ? i * step : w;
    const y = hgt - 2 - (totalSpeedHistory[i] / max) * (hgt - 4);
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.strokeStyle = accent;
  g.lineWidth = 1.4;
  g.stroke();
}

let statusEls = null;
function renderStatus() {
  let activeCount = 0;
  let speed = 0;
  let remaining = 0;
  for (const id of S.activeIds) {
    const v = S.items.get(id);
    if (v && ACTIVE.has(v.status)) {
      activeCount++;
      speed += v.speed || 0;
      if (v.size > 0) remaining += Math.max(0, v.size - (v.downloaded || 0));
    } else {
      S.activeIds.delete(id);
    }
  }
  const s = S.settings || {};
  const th = S.throttle || {};
  if (!statusEls) {
    const shown = h('span', { hidden: true });
    const active = h('b');
    const speedEl = h('b');
    const spark = h('canvas', { class: 'status-spark', id: 'totalSpark', title: 'Live aggregate speed', hidden: true });
    observeCanvas(spark);
    const remEl = h('span', { hidden: true });
    const selected = h('b');
    const limiterVal = h('b');
    const limiterBtn = h(
      'button',
      {
        class: 'status-btn',
        type: 'button',
        'data-pop-trigger': '1',
        title: 'Click for speed limit presets, custom cap, or Gentle mode',
        onClick: (e) => {
          const r = e.currentTarget.getBoundingClientRect();
          openLimiterMenu(r.left, Math.max(8, r.top - 220));
        },
      },
      'Speed limiter: ',
      limiterVal
    );
    const detailsBtn = h('button', {
      class: 'status-btn',
      type: 'button',
      title: 'Toggle details pane (Ctrl+D)',
      text: 'Details',
      onClick: () => {
        S.detailsClosed = !S.detailsClosed;
        saveUi();
        render();
      },
    });
    const statsBtn = h('button', {
      class: 'status-btn',
      type: 'button',
      title: 'Session & lifetime download statistics (Ctrl+Shift+S)',
      text: 'Stats',
      onClick: () => openStats(),
    });
    const capture = h('button', {
      class: 'status-btn right',
      type: 'button',
      title: 'Open Browser capture settings',
      onClick: () => {
        S.optionsTab = 'Browser capture';
        openOptions();
      },
    });
    $('#statusbar').replaceChildren(
      shown,
      h('span', {}, 'Active: ', active),
      h('span', {}, 'Speed: ', speedEl),
      spark,
      remEl,
      h('span', {}, 'Selected: ', selected),
      limiterBtn,
      statsBtn,
      detailsBtn,
      capture
    );
    statusEls = { shown, active, speed: speedEl, spark, rem: remEl, selected, limiter: limiterVal, limiterBtn, statsBtn, detailsBtn, capture };
  }
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  const filtered = S.search.trim() || S.filter.kind !== 'all';
  if (filtered) {
    statusEls.shown.hidden = false;
    setText(statusEls.shown, `Showing ${lastFilteredCount} of ${S.items.size}`);
  } else {
    statusEls.shown.hidden = true;
  }
  setText(statusEls.active, String(activeCount));
  setText(statusEls.speed, fmt.speed(speed) || '0 B/s');
  const showSpark = activeCount > 0 || totalSpeedHistory.some((x) => x > 0);
  if (statusEls.spark.hidden !== !showSpark) statusEls.spark.hidden = !showSpark;
  if (showSpark) drawTotalSpark(statusEls.spark);
  if (activeCount > 0 && remaining > 0) {
    statusEls.rem.hidden = false;
    const aggEta = speed > 0 ? ` · ETA ${fmt.eta(remaining / speed)}` : '';
    setText(statusEls.rem, `${fmt.bytes(remaining)} left${aggEta}`);
  } else {
    statusEls.rem.hidden = true;
  }
  let selBytes = 0;
  for (const id of S.selected) {
    const v = S.items.get(id);
    if (v?.size > 0) selBytes += v.size;
  }
  setText(statusEls.selected, S.selected.size && selBytes > 0 ? `${S.selected.size} (${fmt.bytes(selBytes)})` : String(S.selected.size));
  const tempOn = th.tempThrottle && th.tempThrottle.until > Date.now();
  const effKB = th.effectiveLimitKB || (s.speedLimiterOn ? s.speedLimitKB : 0);
  const limText = tempOn
    ? `${effKB} KB/s (gentle)`
    : th.scheduledActive
      ? `${effKB} KB/s (sched)`
      : s.speedLimiterOn
        ? `${s.speedLimitKB} KB/s`
        : 'off';
  setText(statusEls.limiter, limText);
  statusEls.limiterBtn.classList.toggle('on', effKB > 0);
  statusEls.detailsBtn.hidden = S.selected.size === 0;
  setText(statusEls.detailsBtn, S.detailsClosed ? 'Show details' : 'Hide details');
  const capCls = S.capture?.error ? 'status-btn right bad' : 'status-btn right';
  const capText = S.capture?.error
    ? `Browser capture off: ${S.capture.error}`
    : `Browser capture on 127.0.0.1:${s.serverPort || ''}`;
  if (statusEls.capture.className !== capCls) statusEls.capture.className = capCls;
  setText(statusEls.capture, capText);
}

function renderToolbar() {
  const sel = selectedItems();
  const btn = (act) => $(`.tb[data-act="${act}"]`);
  btn('resume').disabled = !sel.some((v) => v.status !== 'completed' && !ACTIVE.has(v.status));
  btn('stop').disabled = !sel.some((v) => ACTIVE.has(v.status));
  btn('delete').disabled = sel.length === 0;
  const limOn = !!S.settings?.speedLimiterOn || (S.throttle?.effectiveLimitKB || 0) > 0;
  btn('limiter').classList.toggle('on', limOn);
  const qid = currentQueueId();
  const qName = S.queues.find((q) => q.id === qid)?.name || 'main queue';
  btn('startQueue').disabled = queueRunning(qid);
  btn('startQueue').title = `Start "${qName}"`;
  btn('stopQueue').disabled = !queueRunning(qid);
  btn('stopQueue').title = `Stop "${qName}"`;
}

function currentQueueId() {
  return S.filter.kind === 'queue' ? S.filter.id : 'main';
}

function selectedItems() {
  return [...S.selected].map((id) => S.items.get(id)).filter(Boolean);
}

// ---------- details pane ----------

function detailsKey(v) {
  const res = v.size < 0 && !v.resumable ? '?' : v.resumable ? '1' : '0';
  return [
    S.detailsTab || 'overview',
    v.id,
    v.filename,
    v.category,
    v.url,
    v.finalUrl || '',
    v.httpVersion || '',
    v.dir,
    v.referer,
    v.description,
    v.kind,
    v.site,
    v.format,
    res,
    v.status === 'completed' ? '1' : v.status === 'error' ? 'e:' + (v.error || '') : '0',
    v.connections,
    v.speedLimit,
    v.priority,
    Array.isArray(v.tags) ? v.tags.join(',') : '',
    v.activeMirror || '',
    (v.mirrors || []).length,
    v.avScan ? `${v.avScan.status}:${v.avScan.detail || ''}` : '',
    (v.retryLog || []).length,
    (v.redirectChain || []).length,
    Object.keys(v.responseHeaders || {}).length,
    v.checksum ? `${v.checksum.status}:${v.checksum.algorithm}:${v.checksum.actual || ''}` : '',
    v.extractedTo || '',
    v.extractError || '',
  ].join('\0');
}

function makeCopyBtn(text, label = 'Copy') {
  const btn = h('button', {
    class: 'mini-copy',
    type: 'button',
    text: 'Copy',
    title: label,
    'aria-label': label,
    onClick: () => {
      api.call('copyText', text);
      btn.textContent = '✓';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.textContent = 'Copy';
        btn.classList.remove('copied');
      }, 1100);
    },
  });
  return btn;
}

function setDetailsVisible(show) {
  const pane = $('#details');
  const splitter = $('#detailsSplitter');
  pane.hidden = !show;
  splitter.hidden = !show;
  if (show && S.detailsHeight > 0) pane.style.height = `${S.detailsHeight}px`;
  else if (!show) pane.style.height = '';
}

function renderMultiDetails(sel) {
  const pane = $('#details');
  const key = 'multi:' + sel.map((v) => v.id).join(',');
  let totalSize = 0;
  let totalDownloaded = 0;
  let totalSpeed = 0;
  let activeCount = 0;
  for (const v of sel) {
    if (v.size > 0) totalSize += v.size;
    totalDownloaded += v.downloaded || 0;
    if (ACTIVE.has(v.status)) {
      activeCount++;
      totalSpeed += v.speed || 0;
    }
  }
  setDetailsVisible(true);
  if (pane.dataset.key === key) {
    const el = document.getElementById('multiMeta');
    const txt = `${totalSize ? `${fmt.bytes(totalDownloaded)} of ${fmt.bytes(totalSize)}` : fmt.bytes(totalDownloaded)}${activeCount ? ` · ${activeCount} active · ${fmt.speed(totalSpeed)}` : ''}`;
    if (el && el.textContent !== txt) el.textContent = txt;
    return;
  }
  pane.dataset.id = '';
  pane.dataset.key = key;
  const ids = sel.map((v) => v.id);
  const failedIds = sel.filter((v) => v.status === 'error').map((v) => v.id);
  const qSel = queueSelect('', { allowNone: true });
  const catSel = categorySelect('general');
  const prioSel = h('select', {}, h('option', { value: '1', text: 'High' }), h('option', { value: '0', text: 'Normal' }), h('option', { value: '-1', text: 'Low' }));
  prioSel.value = '0';
  const limIn = h('input', { type: 'number', min: 0, step: 64, value: 0 });
  limIn.style.width = '84px';
  const tagIn = h('input', { type: 'text', placeholder: 'Add tag…', class: 'tag-add-in' });
  const addTagBulk = async () => {
    const tag = tagIn.value.trim().toLowerCase();
    if (!tag) return;
    await Promise.all(
      sel.map((v) => {
        const next = [...new Set([...(Array.isArray(v.tags) ? v.tags : []), tag])];
        return api.call('setItem', v.id, { tags: next });
      })
    );
    tagIn.value = '';
    toast(`Tagged ${sel.length} download(s) with #${tag}`, 'ok');
  };
  tagIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addTagBulk();
    }
  });
  pane.replaceChildren(
    h(
      'h3',
      {},
      h('span', { text: `${sel.length} downloads selected` }),
      h('span', { class: 'hint', id: 'multiMeta', text: `${totalSize ? `${fmt.bytes(totalDownloaded)} of ${fmt.bytes(totalSize)}` : fmt.bytes(totalDownloaded)}${activeCount ? ` · ${activeCount} active · ${fmt.speed(totalSpeed)}` : ''}` }),
      h('button', { class: 'icon-btn close', text: '✕', title: 'Hide details', 'aria-label': 'Hide details', onClick: () => ((S.detailsClosed = true), saveUi(), render()) })
    ),
    h(
      'div',
      { class: 'actions' },
      h('label', { class: 'check' }, 'Queue', qSel),
      h('button', { class: 'btn small', text: 'Move', onClick: () => moveItems(ids, qSel.value || null) }),
      h('label', { class: 'check' }, 'Category', catSel),
      h('button', { class: 'btn small', text: 'Set category', onClick: () => (api.call('setItems', ids, { category: catSel.value }), toast('Category updated', 'ok')) }),
      h('label', { class: 'check' }, 'Priority', prioSel),
      h('button', { class: 'btn small', text: 'Set priority', onClick: () => (api.call('setItems', ids, { priority: +prioSel.value }), toast('Priority updated', 'ok')) }),
      h('label', { class: 'check' }, 'Limit (KB/s)', limIn),
      h('button', { class: 'btn small', text: 'Apply limit', onClick: () => (api.call('setItems', ids, { speedLimitKB: Math.max(0, +limIn.value || 0) }), toast('Speed limit applied', 'ok')) })
    ),
    h(
      'div',
      { class: 'actions' },
      failedIds.length
        ? h('button', { class: 'btn small primary', text: `Retry ${failedIds.length} failed`, onClick: () => api.call('start', failedIds) })
        : null,
      h('button', {
        class: 'btn small',
        text: 'Copy URLs',
        onClick: async () => {
          await api.call('copyText', sel.map((v) => v.url).join('\n'));
          toast(`${sel.length} addresses copied`, 'ok');
        },
      }),
      h('button', { class: 'btn small', text: 'Export selected…', onClick: () => api.call('exportList', ids) }),
      tagIn,
      h('button', { class: 'btn small', text: 'Add tag', onClick: addTagBulk })
    )
  );
}

function buildChecksumRow(v) {
  const algoSel = h('select', {}, h('option', { value: 'sha256', text: 'SHA-256' }), h('option', { value: 'md5', text: 'MD5' }), h('option', { value: 'sha1', text: 'SHA-1' }), h('option', { value: 'sha512', text: 'SHA-512' }));
  const expectedIn = h('input', { type: 'text', placeholder: 'Paste expected hash to verify (or click Compute)' });
  const result = h('span', { class: 'hint' });
  const copyBtn = h('button', { class: 'btn small', text: 'Copy', hidden: true });
  let computed = '';
  let computedAlgo = '';
  if (v.checksum) {
    if (v.checksum.algorithm) algoSel.value = v.checksum.algorithm;
    if (v.checksum.expected) expectedIn.value = v.checksum.expected;
    if (v.checksum.actual) {
      computed = v.checksum.actual;
      computedAlgo = v.checksum.algorithm || algoSel.value;
      copyBtn.hidden = false;
    }
    if (v.checksum.status === 'ok') {
      result.className = 'hash-badge ok';
      result.textContent = `Verified (${String(v.checksum.algorithm || '').toUpperCase()}${v.checksum.source === 'server' ? ' · server' : ''})`;
      result.title = computed;
    } else if (v.checksum.status === 'mismatch') {
      result.className = 'hash-badge err';
      result.textContent = `Mismatch (${String(v.checksum.algorithm || '').toUpperCase()})`;
      result.title = `Actual: ${computed}`;
    } else if (v.checksum.error) {
      result.className = 'hash-badge err';
      result.textContent = v.checksum.error;
    }
  }

  const updateMatch = () => {
    if (!computed) return;
    const exp = expectedIn.value.trim().toLowerCase().replace(/\s+/g, '');
    if (!exp) {
      result.className = 'hint';
      result.textContent = computed;
      result.title = computed;
    } else if (exp === computed) {
      result.className = 'hash-badge ok';
      result.textContent = `Match (${computedAlgo.toUpperCase()})`;
      result.title = computed;
    } else {
      result.className = 'hash-badge err';
      result.textContent = `Mismatch (${computedAlgo.toUpperCase()})`;
      result.title = `Actual: ${computed}`;
    }
  };
  expectedIn.addEventListener('input', updateMatch);
  algoSel.addEventListener('change', () => {
    if (computedAlgo !== algoSel.value) {
      computed = '';
      copyBtn.hidden = true;
      result.className = 'hint';
      result.textContent = '';
    }
  });
  copyBtn.addEventListener('click', () => {
    if (!computed) return;
    api.call('copyText', computed);
    toast(`${computedAlgo.toUpperCase()} copied`, 'ok');
  });
  const calcBtn = h('button', {
    class: 'btn small',
    text: 'Compute checksum',
    onClick: async () => {
      calcBtn.disabled = true;
      result.className = 'hint';
      result.textContent = 'Computing…';
      try {
        const res = await api.call('hashFile', v.id, algoSel.value);
        computed = res.hex;
        computedAlgo = res.algorithm;
        copyBtn.hidden = false;
        updateMatch();
      } catch (err) {
        result.className = 'hash-badge err';
        result.textContent = err.message;
      } finally {
        calcBtn.disabled = false;
      }
    },
  });
  return h('div', { class: 'hash-row' }, h('b', { text: 'Checksum' }), algoSel, expectedIn, calcBtn, copyBtn, result);
}

function renderDetails() {
  const pane = $('#details');
  const sel = selectedItems();
  if (!sel.length || S.detailsClosed) {
    setDetailsVisible(false);
    return;
  }
  if (sel.length > 1) return renderMultiDetails(sel);
  const v = sel[0];
  setDetailsVisible(true);
  const key = detailsKey(v);
  // Keep DOM and inputs intact when nothing static changed (or while typing in an input).
  if (pane.dataset.key === key || (pane.dataset.id === v.id && pane.contains(document.activeElement) && document.activeElement.tagName === 'INPUT')) {
    updateDetailsLive(v);
    return;
  }
  pane.dataset.id = v.id;
  pane.dataset.key = key;
  segHoverX = null;
  unobserveDetachedCanvases();
  const canvas = h('canvas', { class: 'seg-canvas', id: 'segCanvas' });
  const sparkCanvas = h('canvas', { class: 'spark-canvas', id: 'speedSpark' });
  observeCanvas(canvas);
  observeCanvas(sparkCanvas);
  const segTip = h('div', { class: 'seg-tip', hidden: true });
  let segMoveRaf = 0;
  let lastSegClientX = 0;
  canvas.addEventListener('mousemove', (e) => {
    lastSegClientX = e.clientX;
    if (segMoveRaf) return;
    segMoveRaf = requestAnimationFrame(() => {
      segMoveRaf = 0;
      const cur = S.items.get(v.id);
      if (!cur || !(cur.size > 0) || !cur.segments?.length) {
        segTip.hidden = true;
        segHoverX = null;
        return;
      }
      const r = canvas.getBoundingClientRect();
      const relX = Math.max(0, Math.min(r.width, lastSegClientX - r.left));
      segHoverX = relX;
      const frac = relX / Math.max(1, r.width);
      const bytePos = frac * cur.size;
      const idx = cur.segments.findIndex((s) => bytePos >= s.start && bytePos <= (s.end >= 0 ? s.end + 1 : cur.size));
      if (idx < 0) {
        segTip.hidden = true;
        drawSegments(cur);
        return;
      }
      const s = cur.segments[idx];
      const left = s.end >= 0 ? Math.max(0, s.end - s.pos + 1) : -1;
      const st = left === 0 ? 'Finished' : s.retrying ? 'Retrying' : s.stalled ? 'Stalled' : s.active ? 'Downloading' : 'Idle';
      const spd = s.active && s.speed > 0 ? ` · ${fmt.speed(s.speed)}` : '';
      segTip.textContent = `#${idx + 1} · ${fmt.bytes(s.start)}–${s.end >= 0 ? fmt.bytes(s.end + 1) : '?'} · ${fmt.bytes(s.pos - s.start)} done${spd} · ${st}`;
      segTip.hidden = false;
      const tipX = Math.max(0, Math.min(r.width - segTip.offsetWidth, relX - segTip.offsetWidth / 2));
      segTip.style.left = `${tipX}px`;
      drawSegments(cur);
    });
  });
  canvas.addEventListener('mouseleave', () => {
    segTip.hidden = true;
    segHoverX = null;
    const cur = S.items.get(v.id);
    if (cur) drawSegments(cur);
  });

  const initLimit = Math.round((v.speedLimit || 0) / 1024);
  const initConn = v.connections || S.settings.connections;
  const limitIn = h('input', { type: 'number', min: 0, step: 64, value: initLimit });
  limitIn.style.width = '90px';
  const connIn = h('input', { type: 'number', min: 1, max: 32, value: initConn });
  connIn.style.width = '60px';
  const applyBtn = h('button', {
    class: 'btn small',
    text: 'Apply',
    disabled: true,
    onClick: async () => {
      await api.call('setItem', v.id, { connections: Math.max(1, +connIn.value || 1), speedLimitKB: Math.max(0, +limitIn.value || 0) });
      applyBtn.disabled = true;
      applyBtn.classList.remove('primary');
      toast(
        v.kind === 'media'
          ? 'Saved. Video connection and speed limits apply from the next resume.'
          : 'Saved. Connection count applies from the next resume.',
        'ok'
      );
    },
  });
  const syncDirty = () => {
    const dirty = (+connIn.value || 1) !== initConn || (+limitIn.value || 0) !== initLimit;
    applyBtn.disabled = !dirty;
    applyBtn.classList.toggle('primary', dirty);
  };
  const onEnterApply = (e) => {
    if (e.key === 'Enter' && !applyBtn.disabled) {
      e.preventDefault();
      applyBtn.click();
    }
  };
  connIn.addEventListener('input', syncDirty);
  limitIn.addEventListener('input', syncDirty);
  connIn.addEventListener('keydown', onEnterApply);
  limitIn.addEventListener('keydown', onEnterApply);

  const isExpiredErr = /HTTP (401|403|404|410)\b/i.test(v.error || '');
  const isArchive = v.status === 'completed' && ARCHIVE_RE.test(v.filename || '');
  const curTab = ['overview', 'connections', 'headers'].includes(S.detailsTab) ? S.detailsTab : 'overview';
  const tabDefs = [
    ['overview', 'Overview'],
    ['connections', `Connections${v.segments?.length ? ` (${v.segments.length})` : ''}`],
    ['headers', `Headers & Log${(v.retryLog || []).length ? ` (${v.retryLog.length})` : ''}`],
  ];
  const switchTab = (id) => {
    if (S.detailsTab === id) return;
    S.detailsTab = id;
    saveUi();
    pane.dataset.key = '';
    renderDetails();
  };
  const detailsTabBar = h(
    'div',
    { class: 'details-tabs', role: 'tablist', 'aria-label': 'Download details sections' },
    tabDefs.map(([id, label], idx) =>
      h('button', {
        type: 'button',
        role: 'tab',
        class: curTab === id ? 'active' : '',
        'aria-selected': curTab === id ? 'true' : 'false',
        tabIndex: curTab === id ? 0 : -1,
        text: label,
        onClick: () => switchTab(id),
        onKeydown: (e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabDefs.length) % tabDefs.length;
            switchTab(tabDefs[next][0]);
            requestAnimationFrame(() => $$('.details-tabs button', pane)[next]?.focus());
          }
        },
      })
    )
  );

  // Editable inline tag chips
  const tags = Array.isArray(v.tags) ? v.tags : [];
  const tagIn = h('input', { type: 'text', class: 'tag-add-in', placeholder: '+ tag', 'aria-label': 'Add tag' });
  const commitTag = async () => {
    const raw = tagIn.value.trim().toLowerCase().replace(/^#/, '');
    if (!raw) return;
    const next = [...new Set([...tags, raw])];
    tagIn.value = '';
    await api.call('setItem', v.id, { tags: next });
  };
  tagIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitTag();
    }
  });
  const tagRow = h(
    'div',
    { class: 'tag-row' },
    ...tags.map((tg) =>
      h(
        'span',
        { class: 'tag-chip' },
        `#${tg}`,
        h('button', {
          type: 'button',
          text: '×',
          title: `Remove tag ${tg}`,
          'aria-label': `Remove tag ${tg}`,
          onClick: () => api.call('setItem', v.id, { tags: tags.filter((x) => x !== tg) }),
        })
      )
    ),
    tagIn
  );

  const overviewBody = [
    h(
      'dl',
      { class: 'kv' },
      h('dt', { text: 'Status' }), h('dd', { id: 'dStatus', text: statusText(v), title: v.error || statusText(v) }),
      h('dt', { text: 'Size' }), h('dd', { id: 'dSize' }),
      h('dt', { text: 'Address' }), h('dd', { class: 'kv-inline', title: v.url }, h('span', { text: v.url }), makeCopyBtn(v.url, 'Copy download address')),
      h('dt', { text: 'Speed' }), h('dd', { id: 'dSpeed' }),
      h('dt', { text: 'Saved to' }),
      h(
        'dd',
        { class: 'kv-inline', title: v.dir },
        h('button', { class: 'kv-link', type: 'button', text: v.dir, title: 'Open folder', onClick: () => api.call('showInFolder', v.id) }),
        makeCopyBtn(v.dir, 'Copy folder path')
      ),
      h('dt', { text: 'Time left' }), h('dd', { id: 'dEta' }),
      h('dt', { text: 'Referer' }),
      v.referer
        ? h('dd', { class: 'kv-inline', title: v.referer }, h('span', { text: v.referer }), makeCopyBtn(v.referer, 'Copy referer'))
        : h('dd', { text: '—' }),
      v.kind === 'media'
        ? [h('dt', { text: 'Source' }), h('dd', { text: `${v.site || 'Video'} via yt-dlp${v.format ? ' · ' + v.format : ''}` })]
        : [h('dt', { text: 'Resume' }), h('dd', { text: v.size < 0 && !v.resumable ? 'Unknown' : v.resumable ? 'Supported' : 'Not supported' })],
      h('dt', { text: 'Description' }), h('dd', { text: v.description || '—' }),
      h('dt', { text: 'Connections' }), h('dd', { id: 'dConn' }),
      h('dt', { text: 'Priority' }), h('dd', { text: v.priority > 0 ? 'High' : v.priority < 0 ? 'Low' : 'Normal' }),
      h('dt', { text: 'Tags' }), h('dd', {}, tagRow),
      v.mirrors?.length
        ? [h('dt', { text: 'Mirrors' }), h('dd', { text: `${v.mirrors.length} backup${v.activeMirror ? ` (active: ${hostOf(v.activeMirror) || v.activeMirror})` : ''}`, title: v.mirrors.join('\n') })]
        : null,
      v.avScan
        ? [
            h('dt', { text: 'Antivirus' }),
            h('dd', {}, h('span', { class: `hash-badge ${v.avScan.status === 'clean' ? 'ok' : v.avScan.status === 'infected' ? 'err' : ''}`, text: `${v.avScan.status}${v.avScan.scanner ? ' · ' + v.avScan.scanner : ''}` })),
          ]
        : null,
      v.extractedTo ? [h('dt', { text: 'Extracted to' }), h('dd', { text: v.extractedTo, title: v.extractedTo })] : null
    ),
    h(
      'div',
      { class: 'actions' },
      h('label', { class: 'check' }, 'Max connections', connIn),
      h('label', { class: 'check' }, 'Speed limit (KB/s, 0 = none)', limitIn),
      applyBtn,
      v.status === 'error'
        ? [
            h('button', { class: 'btn small primary', text: 'Retry', onClick: () => api.call('start', [v.id]) }),
            v.wafBlocked
              ? h('button', {
                  class: 'btn small',
                  text: 'Download via Browser',
                  title: 'Send this URL back to your paired Chrome extension to download directly in the browser',
                  onClick: async () => {
                    await api.call('browserFallback', v.id);
                    toast('Sent to paired browser extension', 'ok');
                  },
                })
              : null,
            isExpiredErr ? h('button', { class: 'btn small', text: 'Update link…', onClick: () => openProperties(v, { focusUrl: true }) }) : null,
            isExpiredErr && v.sourcePage
              ? h('button', {
                  class: 'btn small',
                  text: 'Refresh in browser',
                  title: 'Open source page in your paired browser to refresh expired download links',
                  onClick: async () => {
                    try {
                      const res = await api.call('refreshBatch', v.sourcePage);
                      toast(`Opened page to refresh ${res.items.length} link(s)`, 'ok');
                    } catch (err) {
                      toast(err.message, 'error');
                    }
                  },
                })
              : null,
            h('button', { class: 'btn small', text: 'Copy error', onClick: () => (api.call('copyText', `${v.filename}\n${v.url}\n${v.error || 'Download failed'}`), toast('Diagnostics copied', 'ok')) }),
            /TLS certificate|DNS over HTTPS|Could not resolve|ERR_TLS_CERT_ALTNAME_INVALID/i.test(v.error || '')
              ? h('button', {
                  class: 'btn small',
                  text: 'Connection settings…',
                  onClick: () => {
                    S.optionsTab = 'Connection';
                    openOptions();
                  },
                })
              : null,
          ]
        : null,
      v.status === 'completed'
        ? [
            h('button', { class: 'btn small primary', text: 'Open', onClick: () => api.call('openFile', v.id) }),
            h('button', { class: 'btn small', text: 'Open folder', onClick: () => api.call('showInFolder', v.id) }),
            isArchive
              ? h('button', {
                  class: 'btn small',
                  text: v.extractedTo ? 'Extract again' : 'Extract',
                  onClick: async (ev) => {
                    ev.currentTarget.disabled = true;
                    try {
                      const res = await api.call('extractDownload', v.id);
                      toast(`Extracted to ${res.extractedTo}`, 'ok');
                    } catch (err) {
                      toast(err.message, 'error');
                    } finally {
                      ev.currentTarget.disabled = false;
                    }
                  },
                })
              : null,
          ]
        : h('button', { class: 'btn small', text: 'Show folder', onClick: () => api.call('showInFolder', v.id) })
    ),
    v.status === 'completed' ? buildChecksumRow(v) : null,
  ];

  const connectionsBody = [
    h('div', { class: 'seg-wrap' }, canvas, segTip),
    h(
      'div',
      { class: 'seg-legend' },
      h('span', {}, h('i', { class: 'seg-dot done' }), 'Downloaded'),
      h('span', {}, h('i', { class: 'seg-dot active' }), 'Active edge'),
      h('span', {}, h('i', { class: 'seg-dot warn' }), 'Stalled / Retrying'),
      h('span', {}, h('i', { class: 'seg-dot pending' }), 'Remaining')
    ),
    h(
      'div',
      { class: 'spark-wrap', id: 'sparkWrap', hidden: true },
      sparkCanvas,
      h('span', { class: 'spark-meta', id: 'sparkMeta' })
    ),
    h('div', { id: 'connTable' }),
  ];

  const hdrEntries = Object.entries(v.responseHeaders || {});
  const chain = Array.isArray(v.redirectChain) ? v.redirectChain : [];
  const retryLog = Array.isArray(v.retryLog) ? v.retryLog : [];
  const headersBody = [
    h(
      'div',
      { class: 'hdr-section' },
      h(
        'div',
        { class: 'row' },
        h('b', { text: 'Protocol:' }),
        h('span', { class: 'proto-badge', text: v.httpVersion ? `HTTP/${v.httpVersion}` : 'Unknown' }),
        v.finalUrl && v.finalUrl !== v.url ? h('span', { class: 'hint', text: `Final URL: ${v.finalUrl}`, title: v.finalUrl }) : null
      ),
      chain.length
        ? h(
            'div',
            {},
            h('div', { class: 'hint', text: `Redirect chain (${chain.length} hop${chain.length === 1 ? '' : 's'}):` }),
            h(
              'div',
              { class: 'redirect-chain' },
              ...chain.flatMap((hop) => [
                h('span', { class: 'redirect-hop', title: hop.url, text: `${hop.status ? `[${hop.status}] ` : ''}${hop.url}` }),
                h('span', { class: 'hint', text: '→' }),
              ]),
              h('span', { class: 'redirect-hop', title: v.finalUrl || v.url, text: v.finalUrl || v.url })
            )
          )
        : null,
      hdrEntries.length
        ? h(
            'div',
            {},
            h('div', { class: 'hint', text: 'Server response headers:' }),
            h(
              'table',
              { class: 'hdr-table' },
              h('tbody', {}, hdrEntries.map(([k, val]) => h('tr', {}, h('th', { text: k }), h('td', { text: String(val) }))))
            )
          )
        : h('div', { class: 'hint', text: 'No server response headers captured yet.' }),
      retryLog.length
        ? h(
            'div',
            {},
            h('div', { class: 'hint', text: `Retry & event log (${retryLog.length}):` }),
            h(
              'div',
              { class: 'retry-log' },
              retryLog.slice(-30).reverse().map((ev) =>
                h(
                  'div',
                  { class: 'retry-entry' },
                  h('span', { class: 'rt-time', text: fmt.date(ev.at) }),
                  h('span', { class: 'rt-msg', text: ev.message || ev.reason || String(ev) })
                )
              )
            )
          )
        : h('div', { class: 'hint', text: 'No retries or transfer warnings recorded.' })
    ),
  ];

  pane.replaceChildren(
    h(
      'h3',
      {},
      fileIcon(v),
      h('span', { text: v.filename }),
      v.httpVersion ? h('span', { class: 'proto-badge', text: `HTTP/${v.httpVersion}` }) : null,
      v.checksum?.status === 'ok'
        ? h('span', { class: 'hash-badge ok', text: `Verified (${String(v.checksum.algorithm || '').toUpperCase()})` })
        : v.checksum?.status === 'mismatch'
          ? h('span', { class: 'hash-badge err', text: 'Checksum mismatch' })
          : null,
      h('button', { class: 'icon-btn close', text: '✕', title: 'Hide details (Ctrl+D)', 'aria-label': 'Hide details', onClick: () => ((S.detailsClosed = true), saveUi(), render()) })
    ),
    detailsTabBar,
    ...(curTab === 'connections' ? connectionsBody : curTab === 'headers' ? headersBody : overviewBody)
  );
  updateDetailsLive(v);
}

// Resizable details splitter (mouse + keyboard)
(() => {
  const splitter = $('#detailsSplitter');
  const pane = $('#details');
  splitter.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'Home') return;
    e.preventDefault();
    const curH = pane.getBoundingClientRect().height || S.detailsHeight || 220;
    const next =
      e.key === 'Home'
        ? 220
        : Math.max(120, Math.min(Math.round(innerHeight * 0.6), Math.round(curH + (e.key === 'ArrowUp' ? 24 : -24))));
    S.detailsHeight = next;
    pane.style.height = `${next}px`;
    const sel = selectedItems();
    if (sel.length === 1) drawSegments(sel[0]);
    saveUi();
  });
  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    splitter.classList.add('dragging');
    const startY = e.clientY;
    const startH = pane.getBoundingClientRect().height;
    let splitRaf = 0;
    let lastY = startY;
    const onMove = (ev) => {
      lastY = ev.clientY;
      if (splitRaf) return;
      splitRaf = requestAnimationFrame(() => {
        splitRaf = 0;
        const next = Math.max(120, Math.min(Math.round(innerHeight * 0.6), Math.round(startH + (startY - lastY))));
        S.detailsHeight = next;
        pane.style.height = `${next}px`;
        const sel = selectedItems();
        if (sel.length === 1) drawSegments(sel[0]);
      });
    };
    const onUp = () => {
      if (splitRaf) cancelAnimationFrame(splitRaf);
      splitter.classList.remove('dragging');
      removeEventListener('mousemove', onMove);
      removeEventListener('mouseup', onUp);
      saveUi();
    };
    addEventListener('mousemove', onMove);
    addEventListener('mouseup', onUp);
  });
})();

function updateDetailsLive(v) {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el && el.textContent !== text) el.textContent = text;
  };
  set('dStatus', statusText(v));
  set('dSize', v.size > 0 ? `${fmt.bytes(v.downloaded)} of ${fmt.bytes(v.size)}` : fmt.bytes(v.downloaded));
  set('dSpeed', ACTIVE.has(v.status) ? fmt.speed(v.speed) || '—' : '—');
  set('dEta', ACTIVE.has(v.status) ? fmt.eta(eta(v)) || '—' : '—');
  set('dConn', ACTIVE.has(v.status) ? `${v.activeConnections} active of ${v.connections}` : `${v.connections} max`);
  drawSegments(v);
  drawSpeedSpark(v);
  const segs = v.segments || [];
  const box = document.getElementById('connTable');
  if (!box) return;
  if (!segs.length || v.status === 'completed') {
    if (box.firstChild) box.replaceChildren();
    return;
  }
  let tbody = box.querySelector('tbody');
  if (!tbody) {
    tbody = h('tbody');
    box.replaceChildren(
      h(
        'table',
        { class: 'conn-table' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { text: 'N.' }),
            h('th', { text: 'Starts at' }),
            h('th', { text: 'Downloaded' }),
            h('th', { text: 'Left' }),
            h('th', { class: 'num', text: 'Speed' }),
            h('th', { text: 'State' })
          )
        ),
        tbody
      )
    );
  }
  while (tbody.children.length > segs.length) tbody.lastChild.remove();
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const left = s.end >= 0 ? Math.max(0, s.end - s.pos + 1) : -1;
    const stateTxt =
      left === 0
        ? 'Finished'
        : s.retrying
          ? 'Retrying…'
          : s.stalled
            ? 'Stalled…'
            : s.active
              ? 'Receiving data…'
              : 'Idle';
    const vals = [
      String(i + 1),
      fmt.bytes(s.start),
      fmt.bytes(s.pos - s.start),
      left >= 0 ? fmt.bytes(left) : '?',
      s.active && s.speed > 0 ? fmt.speed(s.speed) : '—',
      stateTxt,
    ];
    let tr = tbody.children[i];
    if (!tr) {
      tr = h('tr', {}, vals.map((t, j) => h('td', { class: j === 4 ? 'num' : '', text: t })));
      tbody.append(tr);
    } else {
      for (let j = 0; j < 6; j++) {
        if (tr.children[j].textContent !== vals[j]) tr.children[j].textContent = vals[j];
      }
    }
  }
}

// Each connection's range is drawn at its position in the file: done bytes in
// blue, active edge in bright green (amber when stalled/retrying), missing dark.
function drawSegments(v) {
  const c = document.getElementById('segCanvas');
  if (!c) return;
  const dpr = devicePixelRatio || 1;
  const { w, h: hgt } = canvasMetrics(c);
  if (!w || !hgt) return;
  const pw = Math.round(w * dpr);
  const ph = Math.round(hgt * dpr);
  if (c.width !== pw || c.height !== ph) {
    c.width = pw;
    c.height = ph;
  }
  const g = c.getContext('2d');
  const { progressBg, pageBg, accent, ok, warn } = cachedThemeColors;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = progressBg;
  g.fillRect(0, 0, w, hgt);
  if (v.status === 'completed') {
    g.fillStyle = ok;
    g.fillRect(0, 0, w, hgt);
    return;
  }
  if (v.kind === 'media' && v.size > 0) {
    g.fillStyle = accent;
    g.fillRect(0, 0, Math.min(1, v.downloaded / v.size) * w, hgt);
    return;
  }
  if (!(v.size > 0)) {
    g.fillStyle = accent;
    g.fillRect(0, 0, ACTIVE.has(v.status) ? w * 0.15 : 0, hgt);
    return;
  }
  for (const s of v.segments || []) {
    const x0 = (s.start / v.size) * w;
    const x1 = (s.pos / v.size) * w;
    const xe = ((s.end + 1) / v.size) * w;
    g.fillStyle = s.retrying || s.stalled ? warn : accent;
    g.fillRect(x0, 0, Math.max(0, x1 - x0), hgt);
    if (s.active) {
      g.fillStyle = s.retrying || s.stalled ? warn : ok;
      g.fillRect(Math.max(x0, x1 - 2), 0, 2, hgt);
    }
    g.fillStyle = pageBg;
    g.fillRect(xe - 0.5, 0, 1, hgt);
  }
  if (segHoverX != null) {
    g.fillStyle = document.documentElement.dataset.theme === 'light' ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255, 255, 255, 0.75)';
    g.fillRect(Math.round(segHoverX) - 0.5, 0, 1, hgt);
  }
}

function drawSpeedSpark(v) {
  const wrap = document.getElementById('sparkWrap');
  const c = document.getElementById('speedSpark');
  const meta = document.getElementById('sparkMeta');
  if (!wrap || !c || !meta) return;
  const hist = speedHistory.get(v.id) || [];
  if (!hist.length && !ACTIVE.has(v.status)) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const pts = hist.length ? hist : [v.speed || 0];
  let max = 0;
  let sum = 0;
  for (const s of pts) {
    if (s > max) max = s;
    sum += s;
  }
  const avg = sum / pts.length;
  const globalCapBps = (S.throttle?.effectiveLimitKB || (S.settings?.speedLimiterOn ? S.settings.speedLimitKB : 0)) * 1024;
  const capBps = v.speedLimit > 0 && globalCapBps > 0 ? Math.min(v.speedLimit, globalCapBps) : v.speedLimit || globalCapBps || 0;
  const scaleMax = Math.max(max, capBps || 0);
  meta.textContent = `Avg ${fmt.speed(avg) || '0 B/s'} · Peak ${fmt.speed(max) || '0 B/s'}${capBps > 0 ? ` · Cap ${fmt.speed(capBps)}` : ''}`;

  const dpr = devicePixelRatio || 1;
  const { w, h: hgt } = canvasMetrics(c);
  if (!w || !hgt) return;
  const pw = Math.round(w * dpr);
  const ph = Math.round(hgt * dpr);
  if (c.width !== pw || c.height !== ph) {
    c.width = pw;
    c.height = ph;
  }
  const g = c.getContext('2d');
  const { pageBg, accent, warn } = cachedThemeColors;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = pageBg;
  g.fillRect(0, 0, w, hgt);
  if (!(scaleMax > 0)) return;
  const step = pts.length > 1 ? w / (pts.length - 1) : w;
  g.beginPath();
  for (let i = 0; i < pts.length; i++) {
    const x = pts.length > 1 ? i * step : w;
    const y = hgt - 3 - (pts[i] / scaleMax) * (hgt - 6);
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.strokeStyle = accent;
  g.lineWidth = 1.6;
  g.stroke();
  g.lineTo(w, hgt);
  g.lineTo(0, hgt);
  g.closePath();
  g.globalAlpha = 0.16;
  g.fillStyle = accent;
  g.fill();
  g.globalAlpha = 1;
  if (capBps > 0) {
    const cy = hgt - 3 - (capBps / scaleMax) * (hgt - 6);
    g.save();
    g.setLineDash([4, 3]);
    g.strokeStyle = warn;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, cy);
    g.lineTo(w, cy);
    g.stroke();
    g.restore();
  }
}

// ---------- list interaction ----------

$('#rows').addEventListener('mousedown', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const id = tr.dataset.id;
  if (e.button === 2 && S.selected.has(id)) return;
  if (e.shiftKey && S.anchor) {
    const ids = visibleItems().map((v) => v.id);
    const [a, b] = [ids.indexOf(S.anchor), ids.indexOf(id)].sort((x, y) => x - y);
    if (!e.ctrlKey) S.selected.clear();
    ids.slice(a, b + 1).forEach((x) => S.selected.add(x));
  } else if (e.ctrlKey) {
    S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
    S.anchor = id;
  } else {
    S.selected = new Set([id]);
    S.anchor = id;
  }
  S.detailsClosed = false;
  saveUi();
  render();
  requestAnimationFrame(() => tr.focus());
});

$('#rows').addEventListener('keydown', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  const ids = visibleItems().map((v) => v.id);
  let i = ids.indexOf(tr.dataset.id);
  if (e.key === 'ArrowDown') i++;
  else if (e.key === 'ArrowUp') i--;
  else if (e.key === 'Home') i = 0;
  else if (e.key === 'End') i = ids.length - 1;
  else if (e.key === ' ') {
    e.preventDefault();
    S.selected.has(tr.dataset.id) ? S.selected.delete(tr.dataset.id) : S.selected.add(tr.dataset.id);
    return render();
  } else return;
  e.preventDefault();
  i = Math.max(0, Math.min(ids.length - 1, i));
  const id = ids[i];
  if (e.shiftKey) {
    if (!S.anchor || !ids.includes(S.anchor)) S.anchor = tr.dataset.id;
    const [a, b] = [ids.indexOf(S.anchor), i].sort((x, y) => x - y);
    S.selected = new Set(ids.slice(a, b + 1));
  } else {
    S.selected = new Set([id]);
    S.anchor = id;
  }
  S.detailsClosed = false;
  const rowHeight = cachedRowHeight || 35;
  const wrap = $('#tableWrap');
  const headerH = 34;
  const rowTop = i * rowHeight;
  const rowBottom = rowTop + rowHeight;
  const viewTop = wrap.scrollTop;
  const viewBottom = viewTop + wrap.clientHeight - headerH;
  if (rowTop < viewTop) wrap.scrollTop = rowTop;
  else if (rowBottom > viewBottom) wrap.scrollTop = Math.max(0, rowBottom - (wrap.clientHeight - headerH));
  render();
  requestAnimationFrame(() => $(`#rows tr[data-id="${CSS.escape(id)}"]`)?.focus());
});

$('#tableWrap').addEventListener('mousedown', (e) => {
  if (!e.target.closest('tr') && !e.target.closest('thead')) {
    S.selected.clear();
    render();
  }
});

$('#rows').addEventListener('dblclick', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const v = S.items.get(tr.dataset.id);
  if (!v) return;
  if (v.status === 'completed') api.call('openFile', v.id);
  else if (ACTIVE.has(v.status)) api.call('pause', [v.id]);
  else api.call('start', [v.id]);
});

async function moveItems(ids, queueId) {
  const previous = new Map();
  for (const id of ids) {
    const old = S.items.get(id)?.queueId || null;
    if (!previous.has(old)) previous.set(old, []);
    previous.get(old).push(id);
  }
  await api.call('setItems', ids, { queueId });
  toast(`${ids.length} download${ids.length === 1 ? '' : 's'} moved`, 'ok', {
    action: {
      label: 'Undo',
      onClick: () => Promise.all([...previous].map(([old, oldIds]) => api.call('setItems', oldIds, { queueId: old }))).catch((e) => toast(e.message, 'error')),
    },
  });
}

$('#rows').addEventListener('contextmenu', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  e.preventDefault();
  const sel = selectedItems();
  const one = sel.length === 1 ? sel[0] : null;
  const ids = sel.map((v) => v.id);
  const canResume = sel.some((v) => v.status !== 'completed' && !ACTIVE.has(v.status));
  const canStop = sel.some((v) => ACTIVE.has(v.status));
  const anyInQueue = sel.some((v) => !!v.queueId);
  const commonQueue = sel.every((v) => v.queueId === sel[0]?.queueId) ? sel[0]?.queueId : undefined;
  const commonPrio = sel.every((v) => (v.priority || 0) === (sel[0]?.priority || 0)) ? sel[0]?.priority || 0 : undefined;
  const moveTo = S.queues.map((q) => ({
    label: `${commonQueue === q.id ? '✓ ' : '   '}Move to queue: ${q.name}`,
    onClick: () => moveItems(ids, q.id),
  }));
  const queueReorder =
    one && S.filter.kind === 'queue' && one.queueId === S.filter.id && one.status !== 'completed'
      ? [
          '-',
          { label: 'Queue order: Move to top', onClick: () => api.call('reorderQueue', one.queueId, one.id, 'top') },
          { label: 'Queue order: Move up', onClick: () => api.call('reorderQueue', one.queueId, one.id, 'up') },
          { label: 'Queue order: Move down', onClick: () => api.call('reorderQueue', one.queueId, one.id, 'down') },
        ]
      : [];
  const oneHost = one ? hostOf(one.url) : '';
  contextMenu(e.clientX, e.clientY, [
    { label: 'Open', disabled: !(one && one.status === 'completed'), onClick: () => api.call('openFile', one.id) },
    { label: 'Open folder', disabled: !one, onClick: () => api.call('showInFolder', one.id) },
    { label: 'Open the page it came from', disabled: !(one && (one.sourcePage || one.referer)), onClick: () => api.call('openSourcePage', one.id) },
    '-',
    { label: 'Resume', disabled: !canResume, onClick: () => act.resume() },
    { label: 'Stop', disabled: !canStop, onClick: () => act.stop() },
    { label: 'Redownload', disabled: !one, onClick: () => api.call('redownload', one.id) },
    '-',
    { label: `${commonPrio === 1 ? '✓ ' : '   '}Priority: High`, onClick: () => api.call('setItems', ids, { priority: 1 }) },
    { label: `${commonPrio === 0 ? '✓ ' : '   '}Priority: Normal`, onClick: () => api.call('setItems', ids, { priority: 0 }) },
    { label: `${commonPrio === -1 ? '✓ ' : '   '}Priority: Low`, onClick: () => api.call('setItems', ids, { priority: -1 }) },
    ...queueReorder,
    '-',
    ...moveTo,
    { label: 'Remove from queues', disabled: !anyInQueue, onClick: () => moveItems(ids, null) },
    '-',
    {
      label: 'Copy address',
      onClick: async () => {
        await api.call('copyText', sel.map((v) => v.url).join('\n'));
        toast(sel.length === 1 ? 'Address copied' : `${sel.length} addresses copied`, 'ok');
      },
    },
    ...(oneHost
      ? [
          {
            label: `Filter by site: ${oneHost}`,
            onClick: () => {
              const next = `site:${oneHost}`;
              $('#search').value = next;
              $('#clearSearch').hidden = false;
              S.search = next;
              $('#tableWrap').scrollTop = 0;
              render();
            },
          },
        ]
      : []),
    { label: 'Export selected…', onClick: () => api.call('exportList', ids) },
    { label: 'Properties', disabled: !one, onClick: () => openProperties(one) },
    '-',
    { label: 'Delete', onClick: () => act.delete() },
  ]);
});

$$('thead th').forEach((th, idx) => {
  const triggerSort = () => {
    const key = th.dataset.sort;
    S.sort = { key, dir: S.sort.key === key ? -S.sort.dir : key === 'filename' ? 1 : -1 };
    saveUi();
    $('#tableWrap').scrollTop = 0;
    render();
    announce(`Sorted by ${th.textContent.trim()}, ${S.sort.dir > 0 ? 'ascending' : 'descending'}`);
  };
  th.addEventListener('click', (e) => {
    if (e.target.classList.contains('col-resizer')) return;
    triggerSort();
  });
  th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerSort();
    }
  });
  if (idx < 5) {
    const resizer = h('span', { class: 'col-resizer', title: 'Drag to resize column (double-click to reset)' });
    resizer.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (S.colWidths) {
        S.colWidths[idx] = 0;
        if (S.colWidths.every((w) => !w)) S.colWidths = null;
      }
      th.style.width = '';
      saveUi();
    });
    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.getBoundingClientRect().width;
      const ths = $$('thead th');
      const widths = ths.map((el, i) => {
        const w = Math.round(el.getBoundingClientRect().width);
        return w > 0 ? w : (S.colWidths?.[i] || 0);
      });
      let colRaf = 0;
      let lastX = startX;
      const onMove = (ev) => {
        lastX = ev.clientX;
        if (colRaf) return;
        colRaf = requestAnimationFrame(() => {
          colRaf = 0;
          const nextW = Math.max(60, Math.round(startW + (lastX - startX)));
          widths[idx] = nextW;
          th.style.width = `${nextW}px`;
        });
      };
      const onUp = () => {
        if (colRaf) cancelAnimationFrame(colRaf);
        removeEventListener('mousemove', onMove);
        removeEventListener('mouseup', onUp);
        S.colWidths = widths;
        saveUi();
      };
      addEventListener('mousemove', onMove);
      addEventListener('mouseup', onUp);
    });
    th.append(resizer);
  }
});

const COL_LABELS = ['File name', 'Size', 'Status', 'Speed', 'Time left', 'Added'];
function applyColumnPrefs() {
  const hidden = new Set(S.hiddenCols || []);
  const table = $('#list');
  const ths = $$('thead th');
  ths.forEach((th, i) => {
    if (S.colWidths?.[i]) th.style.width = `${S.colWidths[i]}px`;
    else th.style.width = '';
  });
  for (const idx of [1, 3, 4, 5]) {
    table.classList.toggle(`hide-col-${idx}`, hidden.has(idx));
  }
}

$('#list thead').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const hidden = new Set(S.hiddenCols || []);
  const toggleCol = (idx) => {
    if (hidden.has(idx)) hidden.delete(idx);
    else hidden.add(idx);
    S.hiddenCols = [...hidden];
    saveUi();
    applyColumnPrefs();
  };
  contextMenu(e.clientX, e.clientY, [
    ...[1, 3, 4, 5].map((i) => ({
      label: `${hidden.has(i) ? '   ' : '✓ '}${COL_LABELS[i]}`,
      onClick: () => toggleCol(i),
    })),
    '-',
    {
      label: 'Reset column widths',
      onClick: () => {
        S.colWidths = null;
        S.hiddenCols = [];
        saveUi();
        applyColumnPrefs();
      },
    },
  ]);
});

const SEARCH_HINT_TOKENS = [
  'status:error',
  'status:downloading',
  '-status:completed',
  'ext:zip',
  'ext:mp4',
  'size:>100mb',
  'size:<10mb',
  'added:today',
  'added:week',
  'site:',
  'tag:',
  'queue:main',
  'cat:video',
];
function buildSearchSuggestions(raw) {
  const parts = String(raw || '').split(/\s+/);
  const last = (parts[parts.length - 1] || '').toLowerCase();
  const dynamic = [];
  if (last.startsWith('site:') || last.startsWith('-site:')) {
    const neg = last.startsWith('-') ? '-' : '';
    const seen = new Set();
    for (const v of S.items.values()) {
      ensureSearchIndex(v);
      if (v._host && !seen.has(v._host)) {
        seen.add(v._host);
        dynamic.push(`${neg}site:${v._host}`);
        if (seen.size >= 8) break;
      }
    }
  } else if (last.startsWith('tag:') || last.startsWith('-tag:')) {
    const neg = last.startsWith('-') ? '-' : '';
    const seen = new Set();
    for (const v of S.items.values()) {
      for (const tg of v.tags || []) {
        const low = String(tg).toLowerCase();
        if (low && !seen.has(low)) {
          seen.add(low);
          dynamic.push(`${neg}tag:${low}`);
        }
      }
    }
  } else if (last.startsWith('queue:')) {
    for (const q of S.queues) dynamic.push(`queue:${q.id}`);
  } else if (last.startsWith('cat:')) {
    for (const c of S.settings?.categories || []) dynamic.push(`cat:${c.id}`);
  }
  const pool = [...new Set([...dynamic, ...SEARCH_HINT_TOKENS])];
  if (!last) return pool.slice(0, 12);
  return pool.filter((tok) => tok.toLowerCase().includes(last) && tok.toLowerCase() !== last).slice(0, 10);
}
function renderSearchHints(raw = '') {
  const box = $('#searchHints');
  if (!box) return;
  const list = buildSearchSuggestions(raw);
  if (!list.length) {
    box.hidden = true;
    return;
  }
  box.replaceChildren(
    h('div', { class: 'sh-title', text: raw.trim() ? 'Matching filters' : 'Quick filter tokens (prefix - to exclude, "quotes" for phrases)' }),
    h(
      'div',
      { class: 'sh-grid' },
      ...list.map((tok) =>
        h('button', {
          class: 'search-hint-btn',
          type: 'button',
          text: tok,
          onMousedown: (e) => {
            e.preventDefault();
            const inp = $('#search');
            const cur = inp.value;
            const replaced = /\S+$/.test(cur) && !/\s$/.test(cur) ? cur.replace(/\S+$/, tok) : (cur.trim() ? `${cur.trim()} ${tok}` : tok);
            inp.value = tok.endsWith(':') ? replaced : `${replaced} `;
            $('#clearSearch').hidden = false;
            box.hidden = !tok.endsWith(':');
            if (tok.endsWith(':')) renderSearchHints(inp.value);
            S.search = inp.value;
            $('#tableWrap').scrollTop = 0;
            render();
            inp.focus();
          },
        })
      )
    )
  );
}
renderSearchHints();

let searchTimer = 0;
$('#search').addEventListener('focus', () => {
  const box = $('#searchHints');
  if (!box) return;
  renderSearchHints($('#search').value);
  box.hidden = !box.children.length;
});
$('#search').addEventListener('blur', () => {
  const box = $('#searchHints');
  if (box) setTimeout(() => (box.hidden = true), 120);
});
$('#search').addEventListener('input', (e) => {
  $('#clearSearch').hidden = !e.target.value;
  const box = $('#searchHints');
  if (box) {
    renderSearchHints(e.target.value);
    box.hidden = !box.children.length;
  }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    S.search = e.target.value;
    $('#tableWrap').scrollTop = 0;
    render();
  }, 120);
});
$('#clearSearch').addEventListener('click', () => {
  clearTimeout(searchTimer);
  $('#search').value = '';
  $('#clearSearch').hidden = true;
  S.search = '';
  render();
  $('#search').focus();
});

$('#toggleSidebar')?.addEventListener('click', () => {
  S.sidebarCollapsed = !S.sidebarCollapsed;
  $('.body')?.classList.toggle('sidebar-collapsed', S.sidebarCollapsed);
  saveUi();
});

let scrollRender = false;
$('#tableWrap').addEventListener('scroll', () => {
  if (scrollRender || lastFilteredCount <= VIRTUAL_THRESHOLD) return;
  scrollRender = true;
  requestAnimationFrame(() => {
    scrollRender = false;
    renderList();
  });
}, { passive: true });

// ---------- toolbar actions ----------

const act = {
  add: () => openAddUrl(),
  batch: () => openBatch(),
  async importList() {
    const added = await api.call('importList');
    if (added?.length) toast(`Imported ${added.length} URL${added.length === 1 ? '' : 's'} into queue`, 'ok');
  },
  resume: () => api.call('start', selectedItems().filter((v) => v.status !== 'completed').map((v) => v.id)),
  stop: () => api.call('pause', selectedItems().map((v) => v.id)),
  stopAll: () => api.call('pauseAll'),
  async delete() {
    const sel = selectedItems();
    if (!sel.length) return;
    const done = sel.filter((v) => v.status === 'completed').length;
    const delFiles = h('input', { type: 'checkbox' });
    const ok = await confirmBox(
      'Delete downloads',
      `Remove ${sel.length} download(s) from the list? Unfinished parts are deleted.`,
      {
        okLabel: 'Delete',
        danger: true,
        extra: done ? h('label', { class: 'check' }, delFiles, `Also delete ${done} completed file(s) from disk`) : null,
      }
    );
    if (ok) {
      const undoRecords = await api.call('remove', sel.map((v) => v.id), { deleteFiles: delFiles.checked });
      S.selected.clear();
      render();
      if (!delFiles.checked && undoRecords?.length) {
        toast(`Removed ${sel.length} download${sel.length === 1 ? '' : 's'}`, 'ok', {
          duration: 8000,
          action: {
            label: 'Undo',
            onClick: () => api.call('restoreRecords', undoRecords).catch((e) => toast(e.message, 'error')),
          },
        });
      }
    }
  },
  async deleteCompleted() {
    if (await confirmBox('Clear completed', 'Remove all completed downloads from the list? Files stay on disk.', { okLabel: 'Remove' })) {
      const undoRecords = await api.call('removeCompleted');
      if (undoRecords?.length) {
        toast(`Cleared ${undoRecords.length} completed download${undoRecords.length === 1 ? '' : 's'}`, 'ok', {
          duration: 8000,
          action: {
            label: 'Undo',
            onClick: () => api.call('restoreRecords', undoRecords).catch((e) => toast(e.message, 'error')),
          },
        });
      }
    }
  },
  startQueue: () => api.call('startQueue', currentQueueId()),
  stopQueue: () => api.call('stopQueue', currentQueueId()),
  scheduler: () => openScheduler(currentQueueId()),
  limiter: () => api.call('updateSettings', { speedLimiterOn: !S.settings.speedLimiterOn }),
  options: () => openOptions(),
  palette: () => openCommandPalette(),
  async importChecksums() {
    const res = await api.call('importChecksums');
    if (res?.matched) toast(`Matched ${res.matched} checksum${res.matched === 1 ? '' : 's'}`, 'ok');
    else if (res && 'matched' in res) toast('No downloads matched that checksum file', 'error');
  },
};

$$('.tb[data-act]').forEach((b) => b.addEventListener('click', () => act[b.dataset.act]()));
$('.tb[data-act="limiter"]').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  openLimiterMenu(e.clientX, e.clientY);
});
$('.tb[data-act="add"]').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  contextMenu(e.clientX, e.clientY, [
    { label: 'Add URL… (Ctrl+N)', onClick: () => act.add() },
    { label: 'Import URLs / cURL / HAR / Metalink… (Ctrl+I)', onClick: () => act.importList() },
    { label: 'Import checksums (SHA256SUMS / MD5SUMS)…', onClick: () => act.importChecksums() },
    '-',
    { label: 'Export all (TXT / CSV / JSON)…', onClick: () => api.call('exportList', []) },
  ]);
});

function handleIncomingUrls(urls, source = 'clipboard') {
  if (!urls?.length) return false;
  if (urls.length > 1) {
    openLinks({ title: source === 'drop' ? 'Dropped links' : 'Pasted addresses', links: urls.map((url) => ({ url, text: '' })) });
    return true;
  }
  const address = urls[0];
  if (isVideoPage(address)) openMedia({ url: address, kind: 'page', source });
  else openFileInfo({ url: address, source });
  return true;
}

function openQuickRename(v) {
  if (ACTIVE.has(v.status) || (v.status !== 'completed' && (v.downloaded || 0) > 0)) {
    return toast('Pause/finish the download or rename before starting', 'error');
  }
  const input = h('input', { type: 'text', value: v.filename });
  modal({
    title: v.status === 'completed' ? 'Rename file on disk' : 'Rename download',
    body: h('div', { class: 'form' }, field('File name', input)),
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Rename',
        primary: true,
        onClick: async () => {
          const name = input.value.trim();
          if (!name) return false;
          if (v.status === 'completed') await api.call('moveItemFile', v.id, { filename: name });
          else await api.call('setItem', v.id, { filename: name });
        },
      },
    ],
  });
  setTimeout(() => {
    input.focus();
    const dot = input.value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }, 10);
}

function openCommandPalette() {
  const s = S.settings || {};
  const setFilter = (filter) => {
    S.filter = filter;
    saveUi();
    $('#tableWrap').scrollTop = 0;
    render();
  };
  const items = [
    { cat: 'Action', label: 'Add URL…', sub: 'Ctrl+N', run: () => act.add() },
    { cat: 'Action', label: 'Add Batch Download…', sub: 'Patterns & ranges', run: () => act.batch() },
    { cat: 'Action', label: 'Import URLs / cURL / HAR / Metalink…', sub: 'Ctrl+I', run: () => act.importList() },
    { cat: 'Action', label: 'Import Checksum File (SHA256SUMS / MD5SUMS)…', sub: 'Auto-verify', run: () => act.importChecksums() },
    { cat: 'Action', label: 'Export History / URLs (TXT / CSV / JSON)…', sub: '', run: () => api.call('exportList', []) },
    { cat: 'Action', label: 'Stop All Downloads', sub: 'Pause everything', run: () => act.stopAll() },
    { cat: 'Action', label: 'Resume All Unfinished in View', sub: '', run: () => api.call('start', visibleItems().filter((v) => v.status !== 'completed' && !ACTIVE.has(v.status)).map((v) => v.id)) },
    { cat: 'Action', label: 'Toggle Speed Limiter', sub: 'Ctrl+L', run: () => act.limiter() },
    { cat: 'Action', label: 'Gentle Mode (512 KB/s for 30m)', sub: 'Temporary cap', run: async () => ((S.throttle = await api.call('setTempThrottle', 512, 30)), renderStatus(), renderToolbar(), toast('Gentle mode enabled (512 KB/s · 30m)', 'ok')) },
    { cat: 'Action', label: 'Open Queues & Scheduler', sub: '', run: () => act.scheduler() },
    { cat: 'Action', label: 'Open Download Statistics', sub: 'Ctrl+Shift+S', run: () => openStats() },
    { cat: 'Action', label: 'Keyboard Shortcuts & Tips', sub: '? / F1', run: () => openShortcuts() },
    { cat: 'Action', label: 'Toggle Sidebar', sub: 'Ctrl+B', run: () => $('#toggleSidebar')?.click() },
    { cat: 'Action', label: 'Toggle Details Pane', sub: 'Ctrl+D', run: () => ((S.detailsClosed = !S.detailsClosed), saveUi(), render()) },
    { cat: 'Action', label: 'Backup Settings & Queues…', sub: 'JSON export', run: async () => ((await api.call('exportBackup'))?.saved && toast('Backup saved', 'ok')) },
    { cat: 'Action', label: 'Restore Settings & Queues…', sub: 'JSON import', run: async () => ((await api.call('importBackup'))?.imported && toast('Backup restored', 'ok')) },
    ...(s.bandwidthProfiles || []).map((p) => ({
      cat: 'Profile',
      label: `Bandwidth: ${p.name}`,
      sub: p.limitKB > 0 ? `${fmt.bytes(p.limitKB * 1024)}/s` : 'Unlimited',
      run: async () => {
        await api.call('applyBandwidthProfile', p.id);
        toast(`Applied profile: ${p.name}`, 'ok');
      },
    })),
    ...['General', 'Connection', 'Save to', 'Browser capture', 'Video', 'Speed limiter'].map((tab) => ({
      cat: 'Options',
      label: `Settings → ${tab}`,
      sub: '',
      run: () => {
        S.optionsTab = tab;
        openOptions();
      },
    })),
    ...[
      ['all', 'All downloads'],
      ['active', 'Active downloads'],
      ['unfinished', 'Unfinished downloads'],
      ['failed', 'Failed downloads'],
      ['finished', 'Finished downloads'],
    ].map(([kind, label]) => ({
      cat: 'View',
      label: `Show: ${label}`,
      sub: '',
      run: () => setFilter({ kind }),
    })),
    ...(s.categories || []).map((c) => ({
      cat: 'Category',
      label: `Category: ${c.name}`,
      sub: '',
      run: () => setFilter({ kind: 'cat', id: c.id }),
    })),
    ...S.queues.map((q) => ({
      cat: 'Queue',
      label: `Queue: ${q.name}`,
      sub: q.running ? 'Running' : 'Stopped',
      run: () => setFilter({ kind: 'queue', id: q.id }),
    })),
    ...['dark', 'light', 'system'].map((th) => ({
      cat: 'Theme',
      label: `Theme: ${th[0].toUpperCase() + th.slice(1)}`,
      sub: '',
      run: () => api.call('updateSettings', { theme: th }),
    })),
    ...['compact', 'comfortable', 'spacious'].map((dn) => ({
      cat: 'Density',
      label: `Density: ${dn[0].toUpperCase() + dn.slice(1)}`,
      sub: '',
      run: () => api.call('updateSettings', { density: dn }),
    })),
  ];

  const input = h('input', { type: 'text', class: 'cmd-input', placeholder: 'Type a command, setting, profile, queue, or filename…', 'aria-label': 'Command palette search' });
  const listEl = h('div', { class: 'cmd-list', role: 'listbox' });
  let filtered = [];
  let activeIdx = 0;
  let dlg = null;

  const runSelected = () => {
    const it = filtered[activeIdx];
    if (!it) return;
    dlg?.close();
    it.run();
  };

  const updateList = () => {
    const q = input.value.trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    const matchesCmd = (it) => {
      const hay = `${it.cat} ${it.label} ${it.sub}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    };
    const cmds = terms.length ? items.filter(matchesCmd) : items.slice(0, 14);
    const dlHits = [];
    if (terms.length) {
      for (const v of S.items.values()) {
        ensureSearchIndex(v);
        if (terms.every((t) => (v._searchText || '').includes(t))) {
          dlHits.push({
            cat: 'File',
            label: v.filename,
            sub: statusText(v),
            run: () => {
              S.filter = { kind: 'all' };
              S.selected = new Set([v.id]);
              S.anchor = v.id;
              S.detailsClosed = false;
              saveUi();
              render();
            },
          });
          if (dlHits.length >= 6) break;
        }
      }
    }
    filtered = [...cmds.slice(0, 14), ...dlHits];
    activeIdx = Math.min(activeIdx, Math.max(0, filtered.length - 1));
    listEl.replaceChildren(
      ...(filtered.length
        ? filtered.map((it, idx) =>
            h(
              'button',
              {
                type: 'button',
                role: 'option',
                class: `cmd-item ${idx === activeIdx ? 'active' : ''}`,
                'aria-selected': idx === activeIdx ? 'true' : 'false',
                onMouseenter: () => {
                  activeIdx = idx;
                  $$('.cmd-item', listEl).forEach((el, j) => {
                    el.classList.toggle('active', j === activeIdx);
                    el.setAttribute('aria-selected', j === activeIdx ? 'true' : 'false');
                  });
                },
                onClick: () => {
                  activeIdx = idx;
                  runSelected();
                },
              },
              h('span', { class: 'cmd-cat', text: it.cat }),
              h('span', { class: 'cmd-lbl', text: it.label }),
              it.sub ? h('span', { class: 'cmd-sub', text: it.sub }) : null
            )
          )
        : [h('div', { class: 'hint', style: 'padding:12px', text: 'No matching commands or downloads.' })])
    );
  };

  input.addEventListener('input', () => {
    activeIdx = 0;
    updateList();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length) activeIdx = (activeIdx + 1) % filtered.length;
      updateList();
      listEl.children[activeIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length) activeIdx = (activeIdx - 1 + filtered.length) % filtered.length;
      updateList();
      listEl.children[activeIdx]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      runSelected();
    }
  });

  updateList();
  dlg = modal({
    title: 'Command Palette',
    body: [input, listEl],
    footerLeft: '↑/↓ to navigate · Enter to run · Esc to close',
    buttons: [{ label: 'Close' }],
  });
}

function openShortcuts() {
  const rows = [
    ['Ctrl/Cmd + K', 'Open Command Palette (actions, settings, profiles, files)'],
    ['Ctrl/Cmd + N', 'Add a new URL (single or multi-line)'],
    ['Ctrl/Cmd + V', 'Paste URL(s) from clipboard directly'],
    ['Ctrl/Cmd + I', 'Import URLs, cURL, HAR, Metalink (.meta4), or IDM .ef2'],
    ['Ctrl/Cmd + F', 'Focus search bar'],
    ['Ctrl/Cmd + A', 'Select all visible downloads'],
    ['Ctrl/Cmd + B', 'Toggle sidebar'],
    ['Ctrl/Cmd + D', 'Toggle details pane'],
    ['Ctrl/Cmd + L', 'Toggle speed limiter'],
    ['Ctrl/Cmd + Shift + S', 'Open Session & Lifetime Download Statistics'],
    ['Ctrl/Cmd + Shift + C', 'Copy selected download URL(s)'],
    ['Alt + Enter', 'Open Properties for selected download'],
    ['F2', 'Rename selected unstarted or completed file'],
    ['Delete', 'Delete selected download(s)'],
    ['Enter / Double-click', 'Open completed file, or toggle Start / Pause on selected'],
    ['Esc', 'Clear search, close popover, or hide details'],
    ['Arrow / Home / End', 'Navigate downloads (Shift to multi-select, Space to toggle)'],
    ['ext: · site: · tag: · status: · size: · added:today · -exclude · "phrase"', 'Structured search filter tokens'],
    ['Drag & drop', 'Drop links or .txt/.har/.meta4 files onto window; drag rows to reorder queues or assign categories'],
    ['? / F1', 'Show this keyboard shortcuts guide'],
  ];
  modal({
    title: 'Keyboard shortcuts & tips',
    body: h(
      'div',
      { class: 'kbd-grid' },
      ...rows.flatMap(([k, desc]) => [h('kbd', { text: k }), h('span', { text: desc })])
    ),
    buttons: [{ label: 'Close', primary: true }],
  });
}

document.addEventListener('keydown', (e) => {
  if ($('#modal-root').children.length) return;
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.shiftKey && k === 'k') {
    e.preventDefault();
    openCommandPalette();
  } else if (mod && !e.shiftKey && k === 'f') {
    e.preventDefault();
    $('#search').focus();
  } else if (mod && !e.shiftKey && k === 'n') {
    e.preventDefault();
    act.add();
  } else if (mod && !e.shiftKey && k === 'i') {
    e.preventDefault();
    act.importList();
  } else if (mod && !e.shiftKey && k === 'b') {
    e.preventDefault();
    $('#toggleSidebar')?.click();
  } else if (mod && !e.shiftKey && k === 'd') {
    e.preventDefault();
    S.detailsClosed = !S.detailsClosed;
    saveUi();
    render();
  } else if (mod && !e.shiftKey && k === 'l') {
    e.preventDefault();
    act.limiter();
  } else if (mod && e.shiftKey && k === 's') {
    e.preventDefault();
    openStats();
  } else if (mod && e.shiftKey && k === 'c') {
    const sel = selectedItems();
    if (sel.length) {
      e.preventDefault();
      api.call('copyText', sel.map((v) => v.url).join('\n'));
      toast(sel.length === 1 ? 'Address copied' : `${sel.length} addresses copied`, 'ok');
    }
  } else if (e.key === 'F1') {
    e.preventDefault();
    openShortcuts();
  } else if (typing) {
    if (e.key === 'Escape') {
      if (document.activeElement === $('#search') && S.search) $('#clearSearch').click();
      document.activeElement.blur();
    }
  } else if (e.key === 'Escape') {
    if (!$('#popover').hidden) closePopover();
    else if (S.search) $('#clearSearch').click();
    else if (!S.detailsClosed && S.selected.size) {
      S.detailsClosed = true;
      saveUi();
      render();
    }
  } else if (e.key === '?') {
    e.preventDefault();
    openShortcuts();
  } else if (e.altKey && e.key === 'Enter') {
    const sel = selectedItems();
    if (sel.length === 1) {
      e.preventDefault();
      openProperties(sel[0]);
    }
  } else if (e.key === 'F2') {
    const sel = selectedItems();
    if (sel.length === 1) {
      e.preventDefault();
      openQuickRename(sel[0]);
    }
  } else if (mod && k === 'v') {
    e.preventDefault();
    api.call('readClipboardUrls').then((urls) => {
      if (!handleIncomingUrls(urls, 'clipboard')) openAddUrl();
    });
  } else if (e.key === 'Delete') act.delete();
  else if (mod && k === 'a') {
    e.preventDefault();
    S.selected = new Set(visibleItems().map((v) => v.id));
    render();
  } else if (e.key === 'Enter') {
    const sel = selectedItems();
    if (!sel.length) return;
    if (sel.length === 1 && sel[0].status === 'completed') return void api.call('openFile', sel[0].id);
    const activeIds = sel.filter((v) => ACTIVE.has(v.status)).map((v) => v.id);
    if (activeIds.length) return void api.call('pause', activeIds);
    const startIds = sel.filter((v) => v.status !== 'completed').map((v) => v.id);
    if (startIds.length) return void api.call('start', startIds);
    api.call('openFile', sel[0].id);
  }
});

// Drag & drop URLs or .txt/.lst/.csv files anywhere on the window.
(() => {
  const overlay = $('#dropOverlay');
  let depth = 0;
  const isInternalDrag = (e) => e.dataTransfer?.types?.includes('application/x-rea-ids');
  const hide = () => {
    depth = 0;
    overlay.hidden = true;
  };
  addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.length || isInternalDrag(e)) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.length || isInternalDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  addEventListener('dragleave', (e) => {
    if (isInternalDrag(e)) return;
    if (--depth <= 0) hide();
  });
  addEventListener('drop', async (e) => {
    if (isInternalDrag(e)) return;
    e.preventDefault();
    hide();
    const files = [...(e.dataTransfer?.files || [])];
    const textFiles = files.filter((f) => /\.(txt|lst|csv|urls?|meta4|metalink|har|ef2)$/i.test(f.name) || f.type.startsWith('text/'));
    if (textFiles.length) {
      let total = 0;
      for (const f of textFiles) {
        const text = await f.text();
        const added = await api.call('importText', text);
        total += added.length;
      }
      if (total) toast(`Imported ${total} URL${total === 1 ? '' : 's'} into queue`, 'ok');
      else toast('No download URLs found in dropped file', 'error');
      return;
    }
    const raw = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '';
    const urls = [...new Set((raw.match(/https?:\/\/[^\s<>"']+/gi) || []))];
    if (!handleIncomingUrls(urls, 'drop')) toast('Drop a link or a .txt URL list', 'error');
  });
})();

// ---------- dialogs ----------

function queueSelect(value = 'main', { allowNone = false } = {}) {
  const sel = h(
    'select',
    {},
    allowNone ? h('option', { value: '', text: '(no queue)' }) : null,
    S.queues.map((q) => h('option', { value: q.id, text: q.name }))
  );
  sel.value = value ?? '';
  return sel;
}

function categorySelect(value) {
  const sel = h('select', {}, S.settings.categories.map((c) => h('option', { value: c.id, text: c.name })));
  sel.value = value || 'general';
  return sel;
}

function catDir(catId) {
  const c = S.settings.categories.find((x) => x.id === catId);
  if (!c || !c.dir) return S.settings.downloadDir;
  return /^([a-z]:[\\/]|\/)/i.test(c.dir) ? c.dir : S.settings.downloadDir.replace(/[\\/]+$/, '') + '\\' + c.dir;
}

function dirPicker(input) {
  const browse = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Browse…',
    onClick: async () => {
      const d = await api.call('chooseDir', input.value);
      if (d) {
        input.value = d;
        input.dispatchEvent(new Event('change'));
      }
    },
  });
  if (!S.recentDirs?.length) return browse;
  const recentBtn = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Recent ▾',
    title: 'Choose from recently used folders',
    onClick: (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      contextMenu(
        r.left,
        r.bottom + 4,
        S.recentDirs.map((dir) => ({
          label: dir,
          onClick: () => {
            input.value = dir;
            input.dispatchEvent(new Event('change'));
          },
        }))
      );
    },
  });
  return h('div', { class: 'row' }, browse, recentBtn);
}

async function openAddUrl(prefill) {
  const initial = prefill || (await api.call('readClipboardUrl')) || '';
  const url = h('textarea', {
    rows: 3,
    placeholder: 'https://… (paste one or multiple URLs, one per line)',
    value: initial,
  });
  url.value = initial;
  const useAuth = h('input', { type: 'checkbox' });
  const user = h('input', { type: 'text', placeholder: 'Login', disabled: true });
  const pass = h('input', { type: 'password', placeholder: 'Password', disabled: true });
  useAuth.addEventListener('change', () => (user.disabled = pass.disabled = !useAuth.checked));
  let m = null;
  const syncPrimaryLabel = () => {
    const btn = m && $('footer .btn.primary', m.box);
    if (!btn) return;
    const urls = [...new Set(url.value.trim().match(/https?:\/\/[^\s<>"']+/gi) || [])];
    if (urls.length > 1) btn.textContent = `Review ${urls.length} URLs…`;
    else if (urls.length === 1 && isVideoPage(urls[0])) btn.textContent = 'Fetch video options…';
    else btn.textContent = 'OK';
  };
  url.addEventListener('input', syncPrimaryLabel);
  url.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
      e.preventDefault();
      $('footer .btn.primary', m.box)?.click();
    }
  });
  m = modal({
    title: 'Enter new address to download',
    body: h(
      'div',
      { class: 'form' },
      field('Address', url, 'Enter to submit · Shift+Enter for new line'),
      h('span'),
      h('label', { class: 'check' }, useAuth, 'Use authorization'),
      field('Login', h('div', { class: 'row' }, user, pass))
    ),
    footerLeft: h('button', {
      class: 'btn small',
      text: 'Import .txt…',
      onClick: async () => {
        m.close();
        await act.importList();
      },
    }),
    buttons: [
      { label: 'Cancel' },
      {
        label: 'OK',
        primary: true,
        onClick: () => {
          const v = url.value.trim();
          const urls = [...new Set(v.match(/https?:\/\/[^\s<>"']+/gi) || [])];
          if (!urls.length) {
            toast('Enter an http:// or https:// address', 'error');
            return false;
          }
          if (urls.length > 1) {
            openLinks({ title: 'Pasted addresses', links: urls.map((address) => ({ url: address, text: '' })) });
            return;
          }
          const address = urls[0];
          if (isVideoPage(address)) openMedia({ url: address, kind: 'page' });
          else openFileInfo({ url: address, auth: useAuth.checked ? { user: user.value, pass: pass.value } : null });
        },
      },
    ],
  });
  syncPrimaryLabel();
}

function attachDiskSpaceHint(dirIn, getSize) {
  const hint = h('div', { class: 'hint' });
  let freeBytes = null;
  let timer = 0;
  const renderHint = () => {
    if (freeBytes == null) return (hint.textContent = '');
    const need = getSize ? getSize() : 0;
    const low = need > 0 && freeBytes < need + 16 * 1024 * 1024;
    hint.className = low ? 'hint bad' : 'hint';
    hint.textContent = low
      ? `Low disk space: ${fmt.bytes(freeBytes)} free, ${fmt.bytes(need)} needed`
      : `${fmt.bytes(freeBytes)} free on target drive`;
  };
  const check = () => {
    clearTimeout(timer);
    api
      .call('diskSpace', dirIn.value.trim())
      .then((s) => {
        freeBytes = s ? s.free : null;
        renderHint();
      })
      .catch(() => {
        freeBytes = null;
        renderHint();
      });
  };
  dirIn.addEventListener('change', check);
  dirIn.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(check, 250);
  });
  check();
  return { hint, check, refresh: renderHint };
}

function openFileInfo(input) {
  const s = S.settings;
  const nameIn = h('input', { type: 'text', value: input.filename || '' });
  const catSel = categorySelect(input.category);
  const dirIn = h('input', { type: 'text', value: catDir(catSel.value) });
  const desc = h('textarea', { rows: 2 });
  desc.value = input.description || '';
  const tagsIn = h('input', { type: 'text', value: Array.isArray(input.tags) ? input.tags.join(', ') : '', placeholder: 'Optional comma/space-separated tags (e.g. work, iso)' });
  const mirrorsIn = h('textarea', { rows: 2, placeholder: 'Optional backup mirror URLs (one per line)' });
  if (Array.isArray(input.mirrors) && input.mirrors.length) mirrorsIn.value = input.mirrors.join('\n');
  const hashIn = h('input', { type: 'text', placeholder: 'Optional SHA-256 / SHA-512 / MD5 / SHA-1 to auto-verify on completion' });
  const catObj = () => S.settings.categories.find((c) => c.id === catSel.value);
  const autoExtractIn = h('input', { type: 'checkbox', checked: !!catObj()?.autoExtract });
  const qSel = queueSelect(input.queueId || 'main');
  const info = h('div', { class: 'hint', text: 'Checking address…' });
  const dupNote = h('div', { class: 'note', hidden: true });
  const edited = { name: !!input.filename, cat: !!input.category, dir: false, extract: false };
  let probed = null;
  const space = attachDiskSpaceHint(dirIn, () => probed?.size || 0);
  nameIn.addEventListener('input', () => (edited.name = true));
  dirIn.addEventListener('change', () => (edited.dir = true));
  dirIn.addEventListener('input', () => (edited.dir = true));
  autoExtractIn.addEventListener('change', () => (edited.extract = true));
  catSel.addEventListener('change', () => {
    edited.cat = true;
    if (!edited.dir) {
      dirIn.value = catDir(catSel.value);
      space.check();
    }
    if (!edited.extract) autoExtractIn.checked = !!catObj()?.autoExtract;
  });
  const extra = { referer: input.referer, cookies: input.cookies, userAgent: input.userAgent, auth: input.auth, authorization: input.authorization };
  let dlg = null;
  let closed = false;
  let probeGen = 0;
  const probeToken = `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const revealItem = (id) => {
    S.filter = { kind: 'all' };
    S.search = '';
    $('#search').value = '';
    $('#clearSearch').hidden = true;
    S.selected = new Set([id]);
    S.detailsClosed = false;
    saveUi();
    render();
    dlg?.close();
  };

  const runProbe = () => {
    const gen = ++probeGen;
    info.className = 'hint';
    info.textContent = 'Checking address…';
    api
      .call('probe', input.url, extra, probeToken)
      .then((p) => {
        if (closed || gen !== probeGen) return;
        probed = p;
        if (!edited.name) nameIn.value = p.filename;
        if (!edited.cat) catSel.value = p.category;
        if (!edited.dir) {
          dirIn.value = p.dir || catDir(catSel.value);
          space.check();
        } else {
          space.refresh();
        }
        if (!edited.extract) autoExtractIn.checked = !!catObj()?.autoExtract;
        info.className = 'hint';
        const digestHint = p.serverDigest ? ` · ${p.serverDigest.algorithm.toUpperCase()} provided by server` : '';
        info.textContent = `${p.size > 0 ? fmt.bytes(p.size) : 'Size unknown'} · ${p.resumable ? 'resume supported' : 'resume not supported'}${p.mime ? ' · ' + p.mime : ''}${digestHint}`;
        if (p.duplicates) {
          dupNote.hidden = false;
          const first = p.duplicateItems?.[0];
          const detail = first
            ? ` Latest: "${first.filename}" (${first.status === 'completed' ? 'Complete' : first.status === 'error' ? 'Failed' : first.size > 0 ? `${Math.round((first.downloaded / first.size) * 100)}%` : first.status}).`
            : '';
          dupNote.replaceChildren(
            h('div', { text: `A matching file is already in your list ${p.duplicates} time(s).${detail} A new copy will get a numbered file name.` }),
            first
              ? h(
                  'div',
                  { class: 'dup-actions' },
                  first.status === 'completed'
                    ? h('button', { class: 'btn small', text: 'Open existing', onClick: () => (api.call('openFile', first.id), dlg?.close()) })
                    : !ACTIVE.has(first.status)
                      ? h('button', { class: 'btn small', text: 'Resume existing', onClick: () => (api.call('start', [first.id]), revealItem(first.id)) })
                      : null,
                  h('button', { class: 'btn small', text: 'Reveal in list', onClick: () => revealItem(first.id) })
                )
              : null
          );
        }
      })
      .catch((e) => {
        if (closed || gen !== probeGen) return;
        const msg = String(e.message || e);
        const isDnsOrTls = /TLS certificate|DNS over HTTPS|Could not resolve|ERR_TLS_CERT_ALTNAME_INVALID/i.test(msg);
        info.className = 'note err';
        if (isDnsOrTls) {
          info.replaceChildren(
            h('div', { text: `Could not check the address: ${msg}` }),
            h(
              'div',
              { class: 'row mt-6' },
              h('button', {
                class: 'btn small',
                text: 'Connection settings…',
                onClick: () => {
                  S.optionsTab = 'Connection';
                  openOptions();
                },
              }),
              h('button', { class: 'btn small', text: 'Retry check', onClick: runProbe }),
              h('span', { class: 'hint', text: 'You can still add it, or switch DNS over HTTPS first.' })
            )
          );
        } else {
          info.textContent = `Could not check the address: ${msg}. You can still add it.`;
        }
      });
  };
  runProbe();

  if (!nameIn.value) {
    try {
      nameIn.value = decodeURIComponent(new URL(input.url).pathname.split('/').pop() || '');
    } catch {} // not a URL or bad escape: leave the name empty
  }

  const submit = (start) => async () => {
    const name = nameIn.value.trim();
    const chosenDir = dirIn.value.trim();
    if (edited.dir && chosenDir) rememberDir(chosenDir);
    const parsedTags = tagsIn.value
      .split(/[\s,]+/)
      .map((t) => t.trim().toLowerCase().replace(/^#/, ''))
      .filter(Boolean);
    const parsedMirrors = mirrorsIn.value
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));
    await api.call('add', {
      url: input.url,
      finalUrl: probed?.finalUrl || undefined,
      prefetchedProbe: probed ? { ...probed, at: probed.probedAt || Date.now() } : undefined,
      filename: edited.name || input.filename ? name : undefined,
      dir: chosenDir || undefined,
      category: catSel.value,
      description: desc.value,
      tags: parsedTags.length ? parsedTags : undefined,
      mirrors: parsedMirrors.length ? parsedMirrors : undefined,
      expectedHash: hashIn.value.trim() || undefined,
      autoExtract: autoExtractIn.checked,
      queueId: start === 'later' ? qSel.value : null,
      start,
      size: probed?.size,
      sourcePage: input.sourcePage || '',
      ...extra,
    });
    if (start === 'later' && s.startQueueOnLater) api.call('startQueue', qSel.value);
  };

  const urlLine = h('input', { type: 'text', value: input.url, readOnly: true });
  dlg = modal({
    title: 'Download file info',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      field('URL', urlLine),
      field('Category', catSel),
      field('Save as', nameIn),
      field('Folder', h('div', {}, h('div', { class: 'row' }, dirIn, dirPicker(dirIn)), space.hint)),
      field('Description', desc),
      field('Tags', tagsIn),
      field('Checksum', hashIn),
      h('span'),
      h('label', { class: 'check' }, autoExtractIn, 'Auto-extract archive (.zip / .tar / .7z / .rar / .zst) after completion'),
      field('Queue', qSel, 'Ctrl+Enter = Download later · Enter = Start download'),
      h(
        'details',
        { class: 'media-adv full', open: Array.isArray(input.mirrors) && input.mirrors.length > 0 },
        h('summary', { text: 'Backup mirrors (automatic failover)' }),
        h('div', { class: 'form' }, field('Mirrors', mirrorsIn))
      ),
      h('div', { class: 'full' }, info),
      h('div', { class: 'full' }, dupNote)
    ),
    footerLeft: input.source === 'browser' ? 'Captured from browser' : input.source === 'clipboard' ? 'Detected in clipboard' : null,
    buttons: [
      { label: 'Cancel' },
      { label: 'Download later', onClick: submit('later') },
      { label: 'Start download', primary: true, onClick: submit('now') },
    ],
    onClose: () => {
      closed = true;
      api.call('probeCancel', probeToken).catch(() => {}); // the probe already finished
    },
  });
  dlg.box.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const btns = $$('footer .btn', dlg.box);
      if (btns[1]) btns[1].click();
    }
  });
}

// Sites whose pages hold a video rather than a file, plus HLS/DASH manifests.
const VIDEO_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|reddit\.com|bilibili\.com|soundcloud\.com)$/i;
function isVideoPage(url) {
  try {
    const u = new URL(url);
    return VIDEO_SITES.test(u.hostname) || /\.(m3u8|mpd)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

function toolProgressText(p) {
  return p.total ? `${fmt.bytes(p.got)} of ${fmt.bytes(p.total)}` : fmt.bytes(p.got);
}

function installButton(name, label, onDone) {
  return h('button', {
    class: 'btn small primary',
    text: label,
    onClick: async (ev) => {
      ev.target.disabled = true;
      try {
        await api.call('installTool', name);
        onDone();
      } catch (err) {
        toast(err.message, 'error');
        ev.target.disabled = false;
      }
    },
  });
}

const QUALITY_PREF = { best: null, audio: { audio: true } };
function pickPreferredOption(options, quality = '') {
  // A site rule from the browser extension wins over the last choice made here.
  if (quality === 'best') return 0;
  const pref = quality ? QUALITY_PREF[quality] || { audio: false, height: +quality } : S.mediaPref;
  if (!pref || !options.length) return 0;
  if (pref.audio) {
    const idx = options.findIndex((o) => o.audio);
    return idx >= 0 ? idx : 0;
  }
  if (pref.height) {
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < options.length; i++) {
      if (options[i].audio) continue;
      const m = /^(\d+)p/.exec(options[i].label || '');
      if (!m) continue;
      const diff = Math.abs(+m[1] - pref.height);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    return best;
  }
  return 0;
}

function openMedia(input) {
  const titleIn = h('input', { type: 'text', value: input.title || '' });
  const qualSel = h('select', { disabled: true }, h('option', { text: 'Looking up…' }));
  const dirIn = h('input', { type: 'text', value: catDir('video') });
  const qSel = queueSelect(input.queueId || 'main');
  const info = h('div', { class: 'hint' });
  const action = h('div', { class: 'full' });
  const previewBox = h('div', { class: 'media-head full', hidden: true });
  const embedSubsCb = h('input', { type: 'checkbox' });
  const subLangsIn = h('input', { type: 'text', placeholder: 'e.g. en,id or all' });
  const audioFmtSel = h(
    'select',
    {},
    [['', 'Original'], ['mp3', 'MP3'], ['m4a', 'M4A / AAC'], ['opus', 'Opus'], ['flac', 'FLAC']].map(([v, l]) => h('option', { value: v, text: l }))
  );
  const codecSel = h(
    'select',
    {},
    [['', 'Auto'], ['h264', 'H.264 / AVC (most compatible)'], ['vp9', 'VP9'], ['av1', 'AV1 (smallest)']].map(([v, l]) => h('option', { value: v, text: l }))
  );
  const embedMetaCb = h('input', { type: 'checkbox', checked: true });
  const embedThumbCb = h('input', { type: 'checkbox' });
  const embedChapCb = h('input', { type: 'checkbox' });
  const sponsorSel = h(
    'select',
    {},
    [
      ['', 'Off'],
      ['sponsor', 'Skip sponsors'],
      ['sponsor,intro,outro', 'Sponsors + Intro/Outro'],
      ['all', 'All SponsorBlock segments'],
    ].map(([v, l]) => h('option', { value: v, text: l }))
  );
  const clipRangeIn = h('input', { type: 'text', placeholder: 'e.g. 00:10-01:30' });
  const liveFromStartCb = h('input', { type: 'checkbox', disabled: true });
  const advMediaOpts = () => ({
    embedSubs: embedSubsCb.checked,
    subLangs: subLangsIn.value.trim(),
    audioFormat: audioFmtSel.value,
    codec: codecSel.value,
    embedMetadata: embedMetaCb.checked,
    embedThumbnail: embedThumbCb.checked,
    embedChapters: embedChapCb.checked,
    sponsorblock: sponsorSel.value,
    clipRange: clipRangeIn.value.trim(),
    liveFromStart: liveFromStartCb.checked,
  });
  let found = null;
  let dirEdited = false;
  let titleEdited = false;
  const space = attachDiskSpaceHint(dirIn, () => found?.options?.[+qualSel.value]?.size || 0);
  dirIn.addEventListener('change', () => (dirEdited = true));
  titleIn.addEventListener('input', () => (titleEdited = true));
  qualSel.addEventListener('change', () => {
    const o = found?.options[+qualSel.value];
    if (o && !dirEdited) {
      dirIn.value = catDir(o.audio ? 'music' : 'video');
      space.check();
    } else {
      space.refresh();
    }
  });

  let dlg = null;
  let closed = false;
  let lookupGen = 0;
  const setActionButtonsDisabled = (disabled) => {
    if (!dlg || closed) return;
    const btns = $$('button', dlg.footer);
    for (let i = 1; i < btns.length; i++) btns[i].disabled = disabled;
  };

  const playlistBox = h('div', { class: 'full', hidden: true });
  let playlistRows = [];

  const lookup = () => {
    const gen = ++lookupGen;
    info.className = 'hint';
    info.textContent = 'Asking yt-dlp what this address offers…';
    action.replaceChildren();
    playlistBox.hidden = true;
    playlistRows = [];
    setActionButtonsDisabled(true);
    api
      .call('mediaInfo', { url: input.url, referer: input.referer, userAgent: input.userAgent, cookieList: input.cookieList })
      .then((m) => {
        if (closed || gen !== lookupGen) return;
        found = m;
        // A bare HLS/DASH manifest only has its file name ("hls-1080p-ddcac") as a
        // title; the page title the browser sent is the better name then.
        const generic = /^generic$/i.test(m.site);
        if (!titleEdited && !(generic && input.title)) titleIn.value = m.title;
        if (m.thumbnail || m.uploader) {
          const thumbEl =
            m.thumbnail && /^https?:\/\//i.test(m.thumbnail)
              ? h('img', {
                  class: 'media-thumb',
                  src: m.thumbnail,
                  alt: '',
                  onError: (ev) => (ev.currentTarget.hidden = true),
                })
              : null;
          const subBits = [m.uploader, m.site, m.duration ? fmt.eta(m.duration) : '', m.isLive ? 'Live' : ''].filter(Boolean);
          previewBox.replaceChildren(
            thumbEl,
            h('div', { class: 'media-meta' }, h('div', { class: 'mm-title', text: m.title || input.title || 'Video' }), h('div', { class: 'mm-sub', text: subBits.join(' · ') }))
          );
          previewBox.hidden = false;
        }
        if (Array.isArray(m.subtitleLangs) && m.subtitleLangs.length) {
          subLangsIn.placeholder = `Available: ${m.subtitleLangs.slice(0, 8).join(', ')}`;
        }
        liveFromStartCb.disabled = !m.isLive;
        qualSel.replaceChildren(
          ...m.options.map((o, i) =>
            h('option', { value: i, text: `${o.label}${o.size ? ' · ~' + fmt.bytes(o.size) : ''}${o.ext ? ' · ' + o.ext : ''}` })
          )
        );
        qualSel.disabled = !m.options.length;
        if (m.options.length) {
          const picked = pickPreferredOption(m.options, input.quality);
          qualSel.value = String(picked);
          const opt = m.options[picked];
          if (opt && !dirEdited) {
            dirIn.value = catDir(opt.audio ? 'music' : 'video');
            space.check();
          } else {
            space.refresh();
          }
        }
        if (m.isPlaylist && m.entries?.length) {
          const filterIn = h('input', { type: 'text', placeholder: 'Filter playlist videos…' });
          filterIn.style.width = '100%';
          const allCb = h('input', { type: 'checkbox', checked: true });
          const countEl = h('div', { class: 'hint' });
          playlistRows = m.entries.map((entry, idx) => {
            const cb = h('input', { type: 'checkbox', checked: true });
            const tr = h(
              'tr',
              {},
              h('td', {}, cb),
              h('td', { text: String(idx + 1) }),
              h('td', { text: entry.title, title: entry.url }),
              h('td', { class: 'num', text: entry.duration ? fmt.eta(entry.duration) : '—' })
            );
            return { entry, cb, tr, hay: `${entry.title} ${entry.url}`.toLowerCase() };
          });
          const syncCount = () => {
            const selN = playlistRows.filter((r) => r.cb.checked).length;
            countEl.textContent = `${selN} of ${playlistRows.length} playlist items selected`;
            setActionButtonsDisabled(selN === 0);
          };
          playlistRows.forEach((r) => r.cb.addEventListener('change', syncCount));
          filterIn.addEventListener('input', () => {
            const term = filterIn.value.trim().toLowerCase();
            for (const r of playlistRows) r.tr.hidden = !!term && !r.hay.includes(term);
          });
          allCb.addEventListener('change', () => {
            for (const r of playlistRows) if (!r.tr.hidden) r.cb.checked = allCb.checked;
            syncCount();
          });
          playlistBox.hidden = false;
          playlistBox.replaceChildren(
            filterIn,
            h('div', { class: 'list-box', style: 'margin-top:6px;max-height:210px' },
              h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, allCb), h('th', { text: '#' }), h('th', { text: 'Video' }), h('th', { class: 'num', text: 'Length' }))), h('tbody', {}, playlistRows.map((r) => r.tr)))
            ),
            countEl
          );
          syncCount();
          info.textContent = `${m.site || 'Playlist'} · ${m.entries.length} videos`;
        } else {
          setActionButtonsDisabled(!m.options.length);
          const bits = [m.site, m.duration ? fmt.eta(m.duration) : '', m.isLive ? 'live stream: records until you stop it' : ''];
          info.textContent = bits.filter(Boolean).join(' · ');
        }
        if (!m.hasFfmpeg) {
          action.replaceChildren(
            h('div', {
              class: 'note',
              text: 'ffmpeg is not installed, so only qualities that come as one file are listed (usually 720p and below). Install ffmpeg in Options → Video for full quality.',
            })
          );
        }
      })
      .catch((e) => {
        if (closed || gen !== lookupGen) return;
        found = null;
        setActionButtonsDisabled(true);
        info.className = 'note err';
        if (/not installed/.test(e.message)) {
          info.textContent = 'Video downloads need yt-dlp, a free open-source downloader (about 18 MB).';
          action.replaceChildren(
            h('div', { class: 'row' }, installButton('ytdlp', 'Install yt-dlp', lookup), h('span', { class: 'hint', id: 'toolProg-ytdlp' }))
          );
        } else {
          info.textContent = e.message;
        }
      });
  };

  const submit = (start) => async () => {
    const o = found?.options[+qualSel.value];
    if (!o) {
      toast('Wait until the video has been looked up', 'error');
      return false;
    }
    const hm = /(\d+)p/.exec(o.label || '');
    S.mediaPref = o.audio ? { audio: true } : hm ? { audio: false, height: +hm[1] } : S.mediaPref;
    saveUi();
    const chosenDir = dirIn.value.trim();
    if (dirEdited && chosenDir) rememberDir(chosenDir);

    if (found.isPlaylist) {
      const chosen = playlistRows.filter((r) => r.cb.checked).map((r) => r.entry);
      if (!chosen.length) return toast('Select at least one playlist video', 'error'), false;
      const items = chosen.map((entry) => ({
        url: entry.url,
        title: entry.title,
        format: o.format,
        formatLabel: o.label,
        estimate: 0,
        audioOnly: !!o.audio,
        videoId: entry.id || '',
        site: found.site,
        impersonate: !!found.impersonate,
        genericImpersonate: !!found.genericImpersonate,
        dir: chosenDir || undefined,
        queueId: qSel.value,
        start: 'later',
        referer: input.referer || found.url,
        sourcePage: input.pageUrl || found.url,
        userAgent: input.userAgent,
        cookieList: input.cookieList,
        ...advMediaOpts(),
      }));
      const added = await api.call('addMediaMany', items);
      toast(`Added ${added.length} playlist video${added.length === 1 ? '' : 's'} to queue`, 'ok');
      if (start === 'now' || (start === 'later' && S.settings.startQueueOnLater)) api.call('startQueue', qSel.value);
      return;
    }

    await api.call('addMedia', {
      url: found.url,
      title: titleIn.value.trim() || found.title,
      format: o.format,
      formatLabel: o.label,
      estimate: o.size,
      audioOnly: !!o.audio,
      videoId: found.id,
      site: found.site,
      impersonate: !!found.impersonate,
      genericImpersonate: !!found.genericImpersonate,
      dir: chosenDir || undefined,
      queueId: start === 'later' ? qSel.value : null,
      start,
      referer: input.referer,
      sourcePage: input.pageUrl || '',
      userAgent: input.userAgent,
      cookieList: input.cookieList,
      subtitles: Array.isArray(input.subtitles) ? input.subtitles : [],
      ...advMediaOpts(),
    });
    if (start === 'later' && S.settings.startQueueOnLater) api.call('startQueue', qSel.value);
  };

  const bundledSubsNote =
    Array.isArray(input.subtitles) && input.subtitles.length
      ? h('div', { class: 'note full', text: `Bundled subtitles (${input.subtitles.length}): will download and mux automatically via ffmpeg.` })
      : null;

  dlg = modal({
    title: 'Download video',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      previewBox,
      field('Address', h('input', { type: 'text', value: input.url, readOnly: true })),
      field('Title', titleIn),
      field('Quality', qualSel),
      field('Folder', h('div', {}, h('div', { class: 'row' }, dirIn, dirPicker(dirIn)), space.hint)),
      field('Queue', qSel, '“Download later” adds it to this queue'),
      bundledSubsNote,
      h(
        'details',
        { class: 'media-adv full' },
        h('summary', { text: 'Advanced media options (subtitles, codec, audio format, SponsorBlock, clip)' }),
        h(
          'div',
          { class: 'form' },
          field('Audio format', audioFmtSel, 'Used when downloading audio-only or extracting audio'),
          field('Codec', codecSel),
          field('Subtitles', h('div', { class: 'row' }, h('label', { class: 'check' }, embedSubsCb, 'Embed'), subLangsIn)),
          field('SponsorBlock', sponsorSel),
          field('Clip range', clipRangeIn, 'Optional start-end time (e.g. 00:10-01:30)'),
          h('span'),
          h(
            'div',
            { class: 'row', style: 'flex-wrap:wrap' },
            h('label', { class: 'check' }, embedMetaCb, 'Metadata'),
            h('label', { class: 'check' }, embedThumbCb, 'Thumbnail'),
            h('label', { class: 'check' }, embedChapCb, 'Chapters'),
            h('label', { class: 'check' }, liveFromStartCb, 'Live from start')
          )
        )
      ),
      playlistBox,
      h('div', { class: 'full' }, info),
      action
    ),
    footerLeft: input.kind === 'hls' ? 'HLS stream found on the page' : input.kind === 'dash' ? 'DASH stream found on the page' : 'Video page',
    buttons: [
      { label: 'Cancel' },
      { label: 'Download later', onClick: submit('later') },
      { label: 'Start download', primary: true, onClick: submit('now') },
    ],
    onClose: () => {
      closed = true;
    },
  });
  lookup();
}

function videoToolsPanel() {
  const box = h('div', { class: 'full', text: 'Checking tools…' });
  const row = (label, t, name, size, extra) =>
    h(
      'div',
      { class: 'tool-row' },
      h('b', { text: label }),
      h('span', { class: t.path ? '' : 'hint', text: t.path ? `${t.version || 'installed'} · ${t.path}` : 'Not found', title: t.path || '' }),
      h('span', { class: 'hint', id: `toolProg-${name}` }),
      t.path
        ? extra || h('span')
        : t.canInstall === false
          ? h('span', { class: 'hint', text: 'Install it with your package manager' })
          : installButton(name, `Install (${size})`, () => refresh())
    );
  const refresh = async () => {
    const t = await api.call('toolsStatus');
    box.replaceChildren(
      row(
        'yt-dlp',
        t.ytdlp,
        'ytdlp',
        '≈18 MB',
        h('button', {
          class: 'btn small',
          text: 'Update',
          onClick: async () => {
            try {
              toast((await api.call('updateYtdlp')) || 'yt-dlp is up to date', 'ok');
              refresh();
            } catch (err) {
              toast(err.message, 'error');
            }
          },
        })
      ),
      row('ffmpeg', t.ffmpeg, 'ffmpeg', '≈200 MB', null)
    );
  };
  refresh();
  return box;
}

function openBatch() {
  const pattern = h('input', { type: 'text', placeholder: 'https://example.com/pictures/img*.jpg' });
  const kind = h('select', {}, h('option', { value: 'numbers', text: 'Numbers' }), h('option', { value: 'letters', text: 'Letters' }));
  const from = h('input', { type: 'text', value: '1' });
  const to = h('input', { type: 'text', value: '10' });
  const width = h('input', { type: 'number', min: 0, max: 10, value: 0 });
  const qSel = queueSelect('main');
  const startNow = h('input', { type: 'checkbox' });
  const preview = h('div', { class: 'hint' });
  const spec = () => ({ pattern: pattern.value.trim(), kind: kind.value, from: from.value, to: to.value, width: +width.value || 0 });
  const update = () => {
    const sp = spec();
    if (!sp.pattern.includes('*')) return (preview.textContent = 'Put one * where the number or letter goes.');
    const fill = (x) => (sp.kind === 'letters' ? String(x) : String(x).padStart(sp.width, '0'));
    const n = sp.kind === 'letters' ? Math.abs(String(sp.to).charCodeAt(0) - String(sp.from).charCodeAt(0)) + 1 : Math.abs(+sp.to - +sp.from) + 1;
    preview.textContent = `${n || 0} files: ${sp.pattern.replace('*', fill(sp.from))} … ${sp.pattern.replace('*', fill(sp.to))}`;
  };
  [pattern, kind, from, to, width].forEach((el) => el.addEventListener('input', update));
  kind.addEventListener('change', () => {
    if (kind.value === 'letters') (from.value = 'a'), (to.value = 'z');
    else (from.value = '1'), (to.value = '10');
    update();
  });
  update();
  modal({
    title: 'Batch download',
    body: [
      h('p', { class: 'hint', text: 'Add a run of sequential files like img001.jpg … img100.jpg. Use * in the address for the changing part.' }),
      h(
        'div',
        { class: 'form' },
        field('Address', pattern),
        field('Replace * with', kind),
        field('From / to', h('div', { class: 'row' }, from, to)),
        field('Wildcard size', width, 'Zero-pad numbers to this many digits (0 = no padding)'),
        field('Queue', qSel),
        h('span'),
        h('label', { class: 'check' }, startNow, 'Start the queue now'),
        h('div', { class: 'full' }, preview)
      ),
    ],
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Add',
        primary: true,
        onClick: async () => {
          const added = await api.call('addBatch', spec(), { queueId: qSel.value });
          toast(`Added ${added.length} files to the queue`, 'ok');
          if (startNow.checked) api.call('startQueue', qSel.value);
        },
      },
    ],
  });
}

function openLinks(payload) {
  const links = (payload.links || []).filter((l) => /^https?:/i.test(l.url));
  const filter = h('input', { type: 'text', placeholder: 'Filter by extension or text, e.g. "zip pdf"' });
  filter.style.width = '100%';
  const all = h('input', { type: 'checkbox' });
  const qSel = queueSelect('main');
  const nameOf = (u) => {
    try {
      return decodeURIComponent(new URL(u).pathname.split('/').pop()) || u;
    } catch {
      return u;
    }
  };
  const knownExts = new Set(S.settings.captureExts);
  const rows = links.map((l) => {
    const name = nameOf(l.url);
    const cb = h('input', { type: 'checkbox', checked: knownExts.has(extOf(name)) });
    const tr = h('tr', {}, h('td', {}, cb), h('td', { text: name, title: l.url }), h('td', { text: extOf(name) }), h('td', { text: l.text || '' }));
    return { l, cb, tr, hay: `${name} ${l.url} ${l.text || ''}`.toLowerCase() };
  });
  const count = h('span');
  const updateCount = () => (count.textContent = `${rows.filter((r) => r.cb.checked).length} of ${rows.length} selected`);
  rows.forEach((r) => r.cb.addEventListener('change', updateCount));
  filter.addEventListener('input', () => {
    const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const r of rows) r.tr.hidden = terms.length > 0 && !terms.some((t) => r.hay.includes(t) || extOf(nameOf(r.l.url)) === t);
  });
  all.addEventListener('change', () => {
    for (const r of rows) if (!r.tr.hidden) r.cb.checked = all.checked;
    updateCount();
  });
  updateCount();
  const add = (startQueue) => async () => {
    const chosen = rows.filter((r) => r.cb.checked);
    if (!chosen.length) return toast('Nothing selected', 'error'), false;
    const batch = chosen.map((r) => {
      let host = '';
      try {
        host = new URL(r.l.url).host;
      } catch {} // not a URL: no host to report
      return {
        url: r.l.url,
        description: r.l.text || '',
        referer: payload.referer,
        cookies: payload.cookieMap?.[host] || '',
        userAgent: payload.userAgent,
        queueId: qSel.value,
        start: 'later',
      };
    });
    const added = await api.call('addItems', batch);
    toast(`Added ${added.length} files`, 'ok');
    if (startQueue) api.call('startQueue', qSel.value);
  };
  modal({
    title: `Download links from ${payload.title || payload.referer || 'page'}`,
    wide: true,
    body: [
      filter,
      h('br'),
      h(
        'div',
        { class: 'list-box' },
        h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, all), h('th', { text: 'File' }), h('th', { text: 'Type' }), h('th', { text: 'Link text' }))), h('tbody', {}, rows.map((r) => r.tr)))
      ),
      h('br'),
      h('div', { class: 'form' }, field('Queue', qSel)),
    ],
    footerLeft: count,
    buttons: [{ label: 'Cancel' }, { label: 'Add to queue', onClick: add(false) }, { label: 'Download now', primary: true, onClick: add(true) }],
  });
}

function openProperties(v, { focusUrl = false } = {}) {
  const isCompleted = v.status === 'completed';
  const canRename = !ACTIVE.has(v.status) && (isCompleted || (v.downloaded || 0) === 0);
  const nameIn = h('input', { type: 'text', value: v.filename, readOnly: !canRename });
  const dirIn = h('input', { type: 'text', value: v.dir, readOnly: !canRename });
  const catSel = categorySelect(v.category);
  const urlIn = h('input', { type: 'text', value: v.url });
  const refIn = h('input', { type: 'text', value: v.referer || '' });
  const desc = h('textarea', { rows: 3 });
  desc.value = v.description || '';
  const saveChanges = async () => {
    const patch = {
      url: urlIn.value.trim(),
      referer: refIn.value.trim(),
      description: desc.value,
      category: catSel.value,
    };
    const nextName = nameIn.value.trim();
    const nextDir = dirIn.value.trim();
    if (isCompleted && canRename && ((nextName && nextName !== v.filename) || (nextDir && nextDir !== v.dir))) {
      await api.call('moveItemFile', v.id, { filename: nextName || v.filename, dir: nextDir || v.dir });
      if (nextDir && nextDir !== v.dir) rememberDir(nextDir);
    } else if (canRename) {
      if (nextName) patch.filename = nextName;
      if (nextDir) patch.dir = nextDir;
    }
    await api.call('setItem', v.id, patch);
  };
  const canResume = v.status !== 'completed' && !ACTIVE.has(v.status);
  const buttons = [
    { label: 'Cancel' },
    { label: 'Save', primary: !canResume, onClick: saveChanges },
  ];
  if (canResume) {
    buttons.push({
      label: 'Save & Resume',
      primary: true,
      onClick: async () => {
        await saveChanges();
        await api.call('start', [v.id]);
      },
    });
  }
  modal({
    title: 'File properties',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      field('File', nameIn, isCompleted ? 'Renames the completed file on disk' : canRename ? 'Editable before download starts' : null),
      field('Category', catSel),
      field('Saved to', canRename ? h('div', { class: 'row' }, dirIn, dirPicker(dirIn)) : dirIn, isCompleted ? 'Moves the completed file on disk' : null),
      field('Size', h('span', { text: v.size > 0 ? fmt.bytes(v.size) : 'unknown' })),
      field('Status', h('span', { text: statusText(v) })),
      field('Address', urlIn, 'Change it when a link expired and you have a fresh one for the same file'),
      field('Referer', refIn),
      field('Description', desc),
      field('Last try', h('span', { text: fmt.date(v.lastTry) || '—' }))
    ),
    buttons,
  });
  if (focusUrl) {
    setTimeout(() => {
      urlIn.focus();
      urlIn.select();
    }, 10);
  }
}

// ---------- browser pairing ----------

// One dialog per waiting request, driven only by the main process's 'pair'
// events: it opens on 'request', shows the tries left on 'update', and closes
// on 'end' with the reason, the same moment the browser learns it.
let pairing = null; // { requestId, dlg, draw(request) }
function closePairing() {
  pairing?.dlg.close();
  pairing = null;
}

function openPairing(request) {
  closePairing();
  const tries = h('div', { class: 'hint' });
  const left = h('div', { class: 'hint' });
  const draw = (r) => {
    tries.textContent = r.approved
      ? 'Allowed. Waiting for the browser to finish…'
      : r.triesLeft < 5
        ? `Wrong code typed in the browser. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left.`
        : '';
  };
  const tick = () => {
    const s = Math.max(0, Math.round((request.expiresAt - Date.now()) / 1000));
    left.textContent = `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  draw(request);
  const timer = setInterval(tick, 1000);
  const { requestId, code, check, name } = request;
  const dlg = modal({
    title: 'Pair a browser',
    body: h(
      'div',
      { class: 'pair-body' },
      h('p', { text: `${name} wants to send downloads to Rea DM.` }),
      h('p', {}, 'Press ', h('b', { text: 'Allow' }), ' if the extension popup shows ', h('b', { class: 'pair-check', text: check }), '.'),
      h('p', { class: 'hint', text: 'Or type this code in the popup:' }),
      h('div', { class: 'pair-code', text: `${code.slice(0, 3)} ${code.slice(3)}`, 'aria-label': code.split('').join(' ') }),
      tries,
      left,
      h('p', { class: 'hint', text: 'Did not start this? Press Deny: nothing is paired without you.' })
    ),
    buttons: [
      { label: 'Deny', onClick: () => api.call('denyPairing', requestId) },
      { label: 'Allow', primary: true, onClick: () => api.call('approvePairing', requestId).then(() => false) },
    ],
    onClose: () => {
      clearInterval(timer);
      if (pairing?.requestId === requestId) pairing = null;
    },
  });
  pairing = { requestId, dlg, draw };
}

function onPairEvent(e) {
  if (e.type === 'request') return openPairing(e.request);
  if (e.requestId !== pairing?.requestId && e.request?.requestId !== pairing?.requestId) return;
  if (e.type === 'update') return pairing.draw(e.request);
  if (e.type === 'end') {
    closePairing();
    toast(e.message, e.reason === 'paired' ? 'ok' : e.reason === 'cancelled' || e.reason === 'replaced' ? '' : 'error');
  }
}

function timeAgo(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

/** One line for troubleshooting: is the server up, what the app ships, how the last pairing went. */
function captureDiagnostics(c) {
  const server = c.ok ? `listening on 127.0.0.1:${c.port}` : `off (${c.error || 'starting'})`;
  const last = c.lastPairing ? `last pairing: ${c.lastPairing.name}, ${c.lastPairing.reason.replace('_', ' ')} ${timeAgo(c.lastPairing.at)}` : 'no pairing attempt since start';
  return [`Server ${server}`, c.bundledExtension && `ships extension ${c.bundledExtension}`, c.pairingRequests ? `${c.pairingRequests} waiting` : '', last].filter(Boolean).join(' · ');
}

/** Options → Browser capture: paired browsers, when the extension was last heard, site rules, native host. */
function browserPanel() {
  const box = h('div', { class: 'full browsers' });
  let nativeStatus = null;
  const loadNative = () =>
    api
      .call('nativeHostStatus')
      .then((st) => {
        nativeStatus = st;
        draw();
      })
      .catch(() => {}); // older build or non-desktop test environment
  const draw = () => {
    const c = S.capture || {};
    const list = c.browsers || [];
    const rules = S.settings.siteRules || [];
    const qName = (id) => S.queues.find((q) => q.id === id)?.name || id;
    const outdated = c.bundledExtension && list.some((b) => b.extVersion && b.extVersion !== c.bundledExtension);
    box.replaceChildren(
      h('div', { class: 'hint', text: `Last heard from the extension: ${timeAgo(c.lastSeen)}` }),
      h('div', { class: 'hint', text: captureDiagnostics(c) }),
      outdated
        ? h('div', {
            class: 'note',
            text: `A paired browser is running an older extension copy (this app ships ${c.bundledExtension}). Open chrome://extensions and click Reload on Rea Download Manager.`,
          })
        : null,
      list.length
        ? h(
            'ul',
            { class: 'plain-list' },
            list.map((b) =>
              h(
                'li',
                {},
                h('span', { text: `${b.name}${b.extVersion ? ` · extension ${b.extVersion}` : ''} · ${timeAgo(b.lastSeen)}` }),
                h('button', {
                  class: 'btn small',
                  text: 'Remove',
                  onClick: async () => {
                    await api.call('revokeBrowser', b.id);
                    S.capture = await api.call('captureStatus');
                    draw();
                  },
                })
              )
            )
          )
        : h('div', { class: 'note', text: 'No browser is paired yet. Open the Rea DM extension popup and press “Pair with the app”.' }),
      h(
        'div',
        { class: 'row mt-6' },
        h('button', {
          class: 'btn small',
          type: 'button',
          text: nativeStatus?.installed ? 'Reinstall Native Host' : 'Install Native Messaging Host',
          title: 'Lets the browser extension launch Rea DM silently without a browser protocol prompt',
          onClick: async (ev) => {
            ev.currentTarget.disabled = true;
            try {
              const res = await api.call('installNativeHost', []);
              nativeStatus = { installed: !!res?.installed, manifestPath: res?.manifestPath };
              toast('Native Messaging host installed', 'ok');
              draw();
            } catch (err) {
              toast(err.message || 'Could not install Native Messaging host', 'error');
            } finally {
              ev.currentTarget.disabled = false;
            }
          },
        }),
        h('span', {
          class: 'hint',
          text: nativeStatus?.installed
            ? 'Native host installed (silent launch enabled)'
            : 'Optional: lets the extension launch Rea DM silently when closed',
        })
      ),
      h('div', { class: 'hint mt-6', text: 'Site profiles & rules (synced with the extension):' }),
      rules.length
        ? h(
            'ul',
            { class: 'plain-list' },
            rules.map((r) =>
              h(
                'li',
                {},
                h('span', {
                  text: `${r.site}: ${[
                    r.queueId ? `queue “${qName(r.queueId)}”` : '',
                    r.quality ? `quality ${r.quality === 'audio' ? 'audio only' : r.quality === 'best' ? 'best' : r.quality + 'p'}` : '',
                    r.maxConnections > 0 ? `${r.maxConnections} conn` : '',
                    r.maxConcurrent > 0 ? `${r.maxConcurrent} files` : '',
                    r.captureExts?.length ? `+${r.captureExts.join(',')}` : '',
                  ]
                    .filter(Boolean)
                    .join(', ')}`,
                }),
                h('button', {
                  class: 'btn small',
                  text: 'Remove',
                  onClick: async () => {
                    S.settings = await api.call('updateSettings', { siteRules: (S.settings.siteRules || []).filter((x) => x.site !== r.site) });
                    draw();
                  },
                })
              )
            )
          )
        : h('div', { class: 'hint', text: 'None.' }),
      h(
        'div',
        { class: 'row mt-6' },
        h('button', {
          class: 'btn small',
          text: 'Export Site Profiles…',
          onClick: async () => {
            const res = await api.call('exportSiteProfiles');
            if (res?.saved) toast(`Exported ${res.count} site profile(s)`, 'ok');
          },
        }),
        h('button', {
          class: 'btn small',
          text: 'Import Site Profiles…',
          onClick: async () => {
            try {
              const res = await api.call('importSiteProfiles');
              if (res?.imported) {
                S.settings = await api.call('settings');
                draw();
                toast(`Imported ${res.count} site profile(s)`, 'ok');
              }
            } catch (err) {
              toast(err.message || 'Could not import site profiles', 'error');
            }
          },
        })
      )
    );
  };
  draw();
  loadNative();
  return box;
}

function openOptions() {
  const base = structuredClone(S.settings);
  const s = structuredClone(S.settings);
  const chk = (key, label) => {
    const cb = h('input', { type: 'checkbox', checked: !!s[key] });
    cb.addEventListener('change', () => (s[key] = cb.checked));
    return h('label', { class: 'check' }, cb, label);
  };
  const num = (key, attrs = {}) => {
    const el = h('input', { type: 'number', value: s[key], ...attrs });
    el.addEventListener('input', () => (s[key] = +el.value));
    return el;
  };
  const txt = (key, join = false) => {
    const el = h('input', { type: 'text', value: join ? s[key].join(' ') : s[key] });
    el.addEventListener('input', () => (s[key] = join ? el.value.split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase()) : el.value));
    return el;
  };
  const choice = (key, options) => {
    const el = h('select', { onChange: (e) => (s[key] = e.target.value) }, options.map(([value, label]) => h('option', { value, text: label })));
    el.value = s[key];
    return el;
  };

  const dirIn = txt('downloadDir');
  const catBox = h('div');
  const renderCats = () =>
    catBox.replaceChildren(
      h('div', { class: 'cat-row hint' }, h('span', { text: 'Name' }), h('span', { text: 'Extensions' }), h('span', { text: 'Sites (* allowed)' }), h('span', { text: 'Folder ({site} {date})' }), h('span', { text: 'Extract' }), h('span')),
      ...s.categories.map((c, i) => {
        const name = h('input', { type: 'text', value: c.name, onInput: (e) => (c.name = e.target.value) });
        const exts = h('input', { type: 'text', value: c.exts.join(' '), onInput: (e) => (c.exts = e.target.value.toLowerCase().split(/[\s,.]+/).filter(Boolean)) });
        const sites = h('input', { type: 'text', value: c.sites.join(' '), onInput: (e) => (c.sites = e.target.value.split(/\s+/).filter(Boolean)) });
        const dir = h('input', { type: 'text', value: c.dir, placeholder: '(download folder)', onInput: (e) => (c.dir = e.target.value) });
        const autoEx = h('input', { type: 'checkbox', checked: !!c.autoExtract, title: 'Auto-extract .zip/.tar archives in this category', onChange: (e) => (c.autoExtract = e.target.checked) });
        const del =
          c.id === 'general'
            ? h('span')
            : h('button', { class: 'icon-btn', text: '✕', title: 'Remove category', onClick: () => (s.categories.splice(i, 1), renderCats()) });
        if (c.id === 'general') exts.disabled = sites.disabled = true;
        return h('div', { class: 'cat-row' }, name, exts, sites, dir, h('label', { class: 'check', style: 'justify-content:center' }, autoEx), del);
      }),
      h('button', {
        class: 'btn small',
        text: '+ New category',
        onClick: () => {
          s.categories.push({ id: 'c' + Date.now().toString(36), name: 'New category', exts: [], sites: [], dir: '', autoExtract: false });
          renderCats();
        },
      })
    );
  renderCats();

  s.siteRules = Array.isArray(s.siteRules) ? s.siteRules : [];
  const rulesBox = h('div', { class: 'full' });
  const renderSiteRules = () =>
    rulesBox.replaceChildren(
      h('div', { class: 'rule-row hint' }, h('span', { text: 'Host (* allowed)' }), h('span', { text: 'Queue' }), h('span', { text: 'Quality' }), h('span', { text: 'Max conn' }), h('span', { text: 'Max files' }), h('span')),
      ...s.siteRules.map((r, i) => {
        const hostIn = h('input', { type: 'text', value: r.site || '', placeholder: '*.example.com', onInput: (e) => (r.site = e.target.value.trim().toLowerCase()) });
        const qSel = queueSelect(r.queueId || '', { allowNone: true });
        qSel.addEventListener('change', (e) => (r.queueId = e.target.value));
        const qualSel = h(
          'select',
          { onChange: (e) => (r.quality = e.target.value) },
          [['', 'Default'], ['best', 'Best'], ['2160', '2160p'], ['1080', '1080p'], ['720', '720p'], ['audio', 'Audio']].map(([val, lbl]) => h('option', { value: val, text: lbl }))
        );
        qualSel.value = r.quality || '';
        const maxConn = h('input', { type: 'number', min: 0, max: 32, value: r.maxConnections || 0, title: 'Max connections per file (0 = default)', onInput: (e) => (r.maxConnections = Math.max(0, +e.target.value || 0)) });
        const maxConc = h('input', { type: 'number', min: 0, max: 16, value: r.maxConcurrent || 0, title: 'Max simultaneous downloads to this host (0 = queue default)', onInput: (e) => (r.maxConcurrent = Math.max(0, +e.target.value || 0)) });
        const del = h('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Remove site rule', onClick: () => (s.siteRules.splice(i, 1), renderSiteRules()) });
        return h('div', { class: 'rule-row' }, hostIn, qSel, qualSel, maxConn, maxConc, del);
      }),
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '+ Add per-host rule',
        onClick: () => {
          s.siteRules.push({ site: '', queueId: '', quality: '', maxConnections: 0, maxConcurrent: 0 });
          renderSiteRules();
        },
      })
    );
  renderSiteRules();

  s.speedSchedule = { enabled: false, start: '09:00', stop: '18:00', limitKB: 2048, days: [1, 2, 3, 4, 5], ...(s.speedSchedule || {}) };
  const ss = s.speedSchedule;
  const ssEnabled = h('input', { type: 'checkbox', checked: !!ss.enabled });
  const ssStart = h('input', { type: 'time', value: ss.start || '09:00', onInput: (e) => (ss.start = e.target.value) });
  const ssStop = h('input', { type: 'time', value: ss.stop || '18:00', onInput: (e) => (ss.stop = e.target.value) });
  const ssLimit = h('input', { type: 'number', min: 1, value: ss.limitKB || 2048, onInput: (e) => (ss.limitKB = Math.max(1, +e.target.value || 1)) });
  const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const ssDays = h(
    'div',
    { class: 'days' },
    DAY.map((d, i) => {
      const cb = h('input', {
        type: 'checkbox',
        checked: (ss.days || []).includes(i),
        onChange: (e) => (ss.days = e.target.checked ? [...new Set([...(ss.days || []), i])] : (ss.days || []).filter((x) => x !== i)),
      });
      return h('label', {}, cb, d);
    })
  );
  const ssControls = [ssStart, ssStop, ssLimit, ...$$('input', ssDays)];
  const syncSs = () => ssControls.forEach((el) => (el.disabled = !ss.enabled));
  ssEnabled.addEventListener('change', () => ((ss.enabled = ssEnabled.checked), syncSs()));
  syncSs();

  const dnsModeSel = choice('dnsMode', [
    ['cloudflare', 'Cloudflare (1.1.1.1 — DNS over HTTPS)'],
    ['google', 'Google (8.8.8.8 — DNS over HTTPS)'],
    ['quad9', 'Quad9 (9.9.9.9 — DNS over HTTPS)'],
    ['custom', 'Custom DNS over HTTPS server'],
    ['system', 'System DNS (OS default)'],
  ]);
  const dnsUrlIn = h('input', {
    type: 'text',
    value: s.dnsCustomUrl || '',
    placeholder: 'https://dns.example/dns-query',
    onInput: (e) => (s.dnsCustomUrl = e.target.value),
  });
  const syncDnsInput = () => {
    dnsUrlIn.disabled = s.dnsMode !== 'custom';
  };
  dnsModeSel.addEventListener('change', syncDnsInput);
  syncDnsInput();
  const dnsTestOut = h('span', { class: 'hint' });
  const dnsTestBtn = h('button', {
    class: 'btn small',
    type: 'button',
    text: 'Test DNS',
    onClick: async () => {
      dnsTestBtn.disabled = true;
      dnsTestOut.className = 'hint';
      dnsTestOut.textContent = 'Testing…';
      try {
        const res = await api.call('testDns', { mode: s.dnsMode, customUrl: s.dnsCustomUrl });
        dnsTestOut.className = 'hint';
        dnsTestOut.textContent = `OK · ${res.latencyMs} ms (${res.addresses[0] || 'resolved'})`;
      } catch (err) {
        dnsTestOut.className = 'hint bad';
        dnsTestOut.textContent = err.message;
      } finally {
        dnsTestBtn.disabled = false;
      }
    },
  });

  const themeSel = choice('theme', [['system', 'Use system setting'], ['dark', 'Dark'], ['light', 'Light']]);
  const densitySel = choice('density', [['compact', 'Compact'], ['comfortable', 'Comfortable'], ['spacious', 'Spacious']]);
  const dupPolicySel = choice('duplicatePolicy', [
    ['ask', 'Ask / number copy (default)'],
    ['rename', 'Auto-rename numbered copy'],
    ['skip', 'Skip duplicate URL'],
    ['resume', 'Resume existing unfinished download'],
  ]);
  const webhookIn = h('input', { type: 'text', value: s.webhookUrl || '', placeholder: 'https://hooks.example/rea-dm', onInput: (e) => (s.webhookUrl = e.target.value.trim()) });
  const postCmdIn = h('input', { type: 'text', value: s.postDownloadCommand || '', placeholder: 'e.g. myscript {file} {category}', onInput: (e) => (s.postDownloadCommand = e.target.value) });

  s.proxy = { mode: 'none', host: '', port: 0, user: '', pass: '', noProxy: 'localhost,127.0.0.1,::1', ...(s.proxy || {}) };
  const px = s.proxy;
  const pxModeSel = h(
    'select',
    { onChange: (e) => ((px.mode = e.target.value), syncProxy()) },
    [
      ['none', 'Direct (no proxy)'],
      ['system', 'System environment (HTTP_PROXY / HTTPS_PROXY)'],
      ['http', 'HTTP proxy (CONNECT)'],
      ['https', 'HTTPS proxy (TLS CONNECT)'],
      ['socks5', 'SOCKS5 proxy (remote DNS)'],
    ].map(([val, lbl]) => h('option', { value: val, text: lbl }))
  );
  pxModeSel.value = px.mode || 'none';
  const pxHostIn = h('input', { type: 'text', value: px.host || '', placeholder: 'proxy.example.com', onInput: (e) => (px.host = e.target.value.trim()) });
  const pxPortIn = h('input', { type: 'number', min: 0, max: 65535, value: px.port || '', placeholder: 'Port', onInput: (e) => (px.port = Math.max(0, Math.min(65535, +e.target.value || 0))) });
  const pxUserIn = h('input', { type: 'text', value: px.user || '', placeholder: 'Username (optional)', onInput: (e) => (px.user = e.target.value) });
  const pxPassIn = h('input', { type: 'password', value: px.pass || '', placeholder: 'Password (optional)', onInput: (e) => (px.pass = e.target.value) });
  const pxNoProxyIn = h('input', { type: 'text', value: px.noProxy || '', placeholder: 'localhost,127.0.0.1,*.local', onInput: (e) => (px.noProxy = e.target.value) });
  const syncProxy = () => {
    const manual = px.mode === 'http' || px.mode === 'https' || px.mode === 'socks5';
    pxHostIn.disabled = pxPortIn.disabled = pxUserIn.disabled = pxPassIn.disabled = !manual;
    pxNoProxyIn.disabled = px.mode === 'none';
  };
  syncProxy();

  const previewAppearance = () => {
    applyAppearance(s);
    const sel = selectedItems();
    if (sel.length === 1 && !S.detailsClosed) drawSegments(sel[0]);
  };
  themeSel.addEventListener('change', previewAppearance);
  densitySel.addEventListener('change', previewAppearance);

  // Linux needs a helper program to read the clipboard; say which one is missing.
  const clipHint = h('p', { class: 'hint', hidden: true });
  api.call('clipboardStatus').then((st) => {
    if (!st.hint) return;
    clipHint.textContent = st.hint;
    clipHint.hidden = false;
  });

  const tabs = {
    General: h(
      'div',
      {},
      h('div', { class: 'form appearance-form' },
        field('Theme', themeSel),
        field('Density', densitySel),
        field('Duplicates', dupPolicySel)
      ),
      chk('launchOnStartup', 'Launch on system startup (starts in the tray)'),
      chk('closeToTray', 'Closing the window keeps the app running in the tray'),
      chk('clipboardMonitor', 'Watch the clipboard for download links'),
      clipHint,
      chk('clipboardWatchVideos', 'Also detect video page and stream links in the clipboard'),
      chk('clipboardBringToFront', 'Bring Rea DM forward when a clipboard link is detected'),
      chk('showAddDialog', 'Show the “Download file info” dialog for captured links'),
      chk('startQueueOnLater', 'Start the queue when a file is added with “Download later”'),
      chk('showCompleteNotice', 'Show a notification when a download completes'),
      chk('autoResumeOnReconnect', 'Automatically retry network-failed downloads after wake or reconnect'),
      chk('preventSleep', 'Keep computer awake while downloads are running'),
      chk('deleteArchiveAfterExtract', 'Delete archive file after verified auto-extraction'),
      chk('avScanOnComplete', 'Run antivirus CLI scan (Defender / ClamAV) on completed downloads'),
      h(
        'div',
        { class: 'form', style: 'margin-top:10px' },
        field('Webhook URL', webhookIn, 'Optional HTTP POST JSON notification sent on download completion'),
        field('Post command', postCmdIn, 'Optional shell command using {file} {dir} {filename} {url} {category} {sha256}')
      ),
      h(
        'div',
        { class: 'row', style: 'margin-top:10px;flex-wrap:wrap' },
        h('button', { class: 'btn small', type: 'button', text: 'Show log file', onClick: () => api.call('showLog') }),
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Backup settings…',
          onClick: async () => {
            const res = await api.call('exportBackup');
            if (res?.saved) toast('Backup saved', 'ok');
          },
        }),
        h('button', {
          class: 'btn small',
          type: 'button',
          text: 'Restore settings…',
          onClick: async () => {
            try {
              const res = await api.call('importBackup');
              if (res?.imported) {
                toast('Backup restored', 'ok');
                dlg?.close();
              }
            } catch (err) {
              toast(err.message || 'Could not restore backup', 'error');
            }
          },
        })
      )
    ),
    Connection: h(
      'div',
      { class: 'form' },
      field('Connections', num('connections', { min: 1, max: 32 }), 'Parallel connections per file when the server supports ranges (1–32; counts > 8 ramp up adaptively)'),
      field('Retries', num('maxRetries', { min: 0, max: 100 }), 'Attempts per connection before the download fails'),
      field('Timeout (s)', num('timeoutSec', { min: 5, max: 600 })),
      h('span'),
      chk('http2Enabled', 'Use HTTP/2 for HTTPS downloads when supported (automatic HTTP/1.1 fallback)'),
      h('span'),
      chk('preferChromiumNet', 'Use Chromium network stack (HTTP/3 QUIC & browser TLS fingerprint)'),
      field('Proxy', pxModeSel),
      field('Proxy host', h('div', { class: 'proxy-grid' }, pxHostIn, pxPortIn)),
      field('Proxy auth', h('div', { class: 'row' }, pxUserIn, pxPassIn)),
      field('Bypass list', pxNoProxyIn, 'Hosts that skip the proxy (comma-separated, * allowed)'),
      field('DNS', h('div', { class: 'row' }, dnsModeSel, dnsTestBtn), 'DNS over HTTPS avoids ISP DNS filtering and matches browser Secure DNS. Local addresses still use system DNS.'),
      field('Custom DoH URL', dnsUrlIn, 'HTTPS RFC 8484 endpoint used when DNS is set to Custom'),
      h('span'),
      dnsTestOut,
      h('div', { class: 'full hint mt-6', text: 'Per-host concurrency & site rules (max connections / simultaneous files per domain, 0 = default):' }),
      rulesBox
    ),
    'Save to': h('div', {}, h('div', { class: 'form' }, field('Download folder', h('div', { class: 'row' }, dirIn, dirPicker(dirIn)))), h('br'), h('p', { class: 'hint', text: 'Files are sorted into categories by extension (and optionally by site). Folders support tokens: {site}, {date}, {year}, {month}, {ext}, {category}.' }), catBox),
    'Browser capture': h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('captureEnabled', 'Take over downloads from the browser extension')),
      field('File types', txt('captureExts', true), 'Extensions the extension hands to Rea DM (space separated)'),
      field('Min size (KB)', num('captureMinSizeKB', { min: 0 }), 'Smaller files stay in the browser (0 = no minimum)'),
      field('Skip sites', txt('captureSkipSites', true), 'Never take over downloads from these hosts (* allowed)'),
      field('Port', num('serverPort', { min: 1024, max: 65535 }), 'Local port the extension talks to (127.0.0.1 only)'),
      field(
        'Extension',
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn small', text: 'Open extension folder', onClick: () => api.call('openExtensionDir') }),
          h('button', {
            class: 'btn small',
            text: 'Copy folder path',
            onClick: async () => {
              const p = await api.call('copyExtensionDir');
              toast(`Copied: ${p}`, 'ok');
            },
          }),
          h('span', { class: 'hint', text: 'chrome://extensions → Developer mode → Load unpacked → pick this folder' })
        )
      ),
      field('Browsers', browserPanel())
    ),
    Video: h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('mediaButton', 'Show a “Download video” button on videos in the browser')),
      h('div', { class: 'full' }, chk('mediaUseCookies', 'Pass browser cookies to yt-dlp (for age-restricted, private or members-only videos)')),
      h('div', {
        class: 'full note',
        text: 'Video pages, YouTube and HLS/DASH streams are downloaded with yt-dlp; ffmpeg joins separate video and audio tracks. Some sites flag accounts used with downloaders, so leave cookies off unless a video needs them. DRM-protected services (Netflix, Disney+, Spotify and similar) are not supported.',
      }),
      videoToolsPanel()
    ),
    'Speed limiter': h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('speedLimiterOn', 'Limit the total download speed')),
      field('Maximum (KB/s)', num('speedLimitKB', { min: 1 }), 'Shared by all downloads. Per-file limits are set in the details pane.'),
      h('div', { class: 'full' }, h('label', { class: 'check' }, ssEnabled, 'Scheduled speed limit (e.g. cap during work hours)')),
      field('Window', h('div', { class: 'row' }, ssStart, h('span', { text: 'to' }), ssStop)),
      field('Scheduled (KB/s)', ssLimit),
      field('Days', ssDays),
      h('div', { class: 'full note', text: 'Servers may drop very slow connections; avoid tight limits for servers that cannot resume.' })
    ),
  };
  const content = h('div', { role: 'tabpanel' });
  const tabNames = Object.keys(tabs);
  const tabBar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Options sections' });
  const show = (name) => {
    S.optionsTab = name;
    saveUi();
    $$('button', tabBar).forEach((b) => {
      const on = b.textContent === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    content.replaceChildren(tabs[name]);
  };
  tabNames.forEach((name, idx) =>
    tabBar.append(
      h('button', {
        type: 'button',
        role: 'tab',
        text: name,
        onClick: () => show(name),
        onKeydown: (e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabNames.length) % tabNames.length;
            show(tabNames[next]);
            $$('button', tabBar)[next]?.focus();
          }
        },
      })
    )
  );
  show(tabs[S.optionsTab] ? S.optionsTab : 'General');
  let saved = false;
  let dlg = null;
  const hasUnsavedChanges = () => {
    const cleanDraft = { ...s, siteRules: (s.siteRules || []).filter((r) => r && r.site) };
    return Object.keys(changedSettings(base, cleanDraft)).length > 0;
  };
  dlg = modal({
    title: 'Options',
    wide: true,
    body: [tabBar, content],
    onBeforeClose: async () => {
      if (saved || !hasUnsavedChanges()) return true;
      return await confirmBox('Discard unsaved changes?', 'You have unsaved changes in Options. Close without saving?', { okLabel: 'Discard', danger: true });
    },
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Save',
        primary: true,
        onClick: async () => {
          // Drop blank site rules before saving.
          s.siteRules = (s.siteRules || []).filter((r) => r && r.site);
          // Send only what changed here: skipped sites, site rules and paired
          // browsers can change while this window is open, and an old copy of
          // them must never be written back.
          const changes = changedSettings(base, s);
          if (Object.keys(changes).length) await api.call('updateSettings', changes);
          saved = true;
        },
      },
    ],
    onClose: () => {
      if (!saved) {
        applyAppearance(S.settings);
        render();
      }
    },
  });
}

function openScheduler(initialId) {
  let current = structuredClone(S.queues.find((q) => q.id === initialId) || S.queues[0]);
  let snapshot = JSON.stringify(current);
  const isDirty = () => JSON.stringify(current) !== snapshot;
  const list = h('div', { class: 'qlist' });
  const editor = h('div');
  const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const selectQueue = async (q) => {
    if (q.id === current.id) return;
    if (isDirty()) {
      const ok = await confirmBox('Unsaved queue changes', `Discard unsaved changes to "${current.name || 'Queue'}"?`, { okLabel: 'Discard', danger: true });
      if (!ok) return;
    }
    current = structuredClone(q);
    snapshot = JSON.stringify(current);
    renderAll();
  };

  const renderList = () =>
    list.replaceChildren(
      ...S.queues.map((q) =>
        h(
          'div',
          {
            class: q.id === current.id ? 'active' : '',
            role: 'button',
            tabIndex: 0,
            onClick: () => selectQueue(q),
            onKeydown: (e) => (e.key === 'Enter' || e.key === ' ') && selectQueue(q),
          },
          h('span', { class: `dot ${q.running ? 'run' : ''}` }),
          q.name
        )
      )
    );

  const renderEditor = () => {
    const q = current;
    const sc = q.schedule;
    const name = h('input', { type: 'text', value: q.name, onInput: (e) => (q.name = e.target.value) });
    const conc = h('input', { type: 'number', min: 1, max: 16, value: q.concurrent, onInput: (e) => (q.concurrent = +e.target.value) });
    const qSpeed = h('input', { type: 'number', min: 0, step: 64, value: q.speedLimitKB || 0, onInput: (e) => (q.speedLimitKB = Math.max(0, +e.target.value || 0)) });
    const retry = h('input', { type: 'checkbox', checked: q.retryFailed, onChange: (e) => (q.retryFailed = e.target.checked) });
    const en = h('input', { type: 'checkbox', checked: sc.enabled });
    const start = h('input', { type: 'time', value: sc.start, onInput: (e) => (sc.start = e.target.value) });
    const stop = h('input', { type: 'time', value: sc.stop, onInput: (e) => (sc.stop = e.target.value) });
    const date = h('input', { type: 'date', value: sc.date, onInput: (e) => (sc.date = e.target.value) });
    const days = h(
      'div',
      { class: 'days' },
      DAY.map((d, i) => {
        const cb = h('input', {
          type: 'checkbox',
          checked: sc.days.includes(i),
          onChange: (e) => (sc.days = e.target.checked ? [...new Set([...sc.days, i])] : sc.days.filter((x) => x !== i)),
        });
        return h('label', {}, cb, d);
      })
    );
    const scheduleControls = [start, stop, date, ...$$('input', days)];
    const syncSchedule = () => scheduleControls.forEach((control) => (control.disabled = !sc.enabled));
    en.addEventListener('change', (e) => {
      sc.enabled = e.target.checked;
      syncSchedule();
    });
    syncSchedule();
    const onDone = h(
      'select',
      { onChange: (e) => (q.onDone = e.target.value) },
      h('option', { value: 'none', text: 'Do nothing' }),
      h('option', { value: 'exit', text: 'Exit Rea DM' }),
      h('option', { value: 'sleep', text: 'Put the computer to sleep' }),
      h('option', { value: 'shutdown', text: 'Shut down the computer' })
    );
    onDone.value = q.onDone;
    const files = [...S.items.values()].filter((v) => v.queueId === q.id);
    editor.replaceChildren(
      h(
        'div',
        { class: 'form' },
        field('Queue name', name),
        field('Download', h('div', { class: 'row' }, conc, h('span', { text: 'files at the same time' }))),
        field('Queue limit', h('div', { class: 'row' }, qSpeed, h('span', { class: 'hint', text: 'KB/s (0 = no per-queue cap)' }))),
        h('span'),
        h('label', { class: 'check' }, retry, 'Retry failed files once per run'),
        h('span'),
        h('label', { class: 'check' }, en, 'Start / stop on a schedule'),
        field('Start at', start),
        field('Stop at', stop, 'Leave empty to run until the queue is empty'),
        field('Days', days),
        field('Only on date', date, 'Optional: a one-time run on this date (overrides days)'),
        field('When done', onDone),
        h('div', {
          class: 'full hint',
          text: `${files.length} file(s) in this queue, ${files.filter((v) => v.status !== 'completed').length} unfinished.${sc.enabled && q.nextRun ? ` Next run: ${new Date(q.nextRun).toLocaleString()}.` : ''} The app must be running (the tray is enough) for scheduled starts.`,
        })
      )
    );
  };
  const renderAll = () => {
    renderList();
    renderEditor();
  };
  renderAll();
  const save = async () => {
    const saved = await api.call('saveQueue', current);
    S.queues = await api.call('queues');
    current = structuredClone(S.queues.find((q) => q.id === saved.id) || saved);
    snapshot = JSON.stringify(current);
    renderAll();
    return current;
  };
  modal({
    title: 'Queues and scheduler',
    wide: true,
    body: h('div', { class: 'split' }, list, editor),
    footerLeft: h(
      'div',
      { class: 'row' },
      h('button', {
        class: 'btn small',
        text: '+ New queue',
        onClick: async () => {
          if (isDirty()) {
            const ok = await confirmBox('Unsaved queue changes', `Discard unsaved changes to "${current.name || 'Queue'}"?`, { okLabel: 'Discard', danger: true });
            if (!ok) return;
          }
          current = { id: '', name: 'New queue', concurrent: 1, retryFailed: true, onDone: 'none', schedule: { enabled: false, start: '02:00', stop: '', days: [0, 1, 2, 3, 4, 5, 6], date: '' } };
          snapshot = JSON.stringify(current);
          renderAll();
        },
      }),
      ' ',
      h('button', {
        class: 'btn small danger',
        text: 'Delete',
        onClick: async () => {
          if (!current.id || current.id === 'main') return toast('The main queue cannot be deleted', 'error');
          await api.call('deleteQueue', current.id);
          S.queues = await api.call('queues');
          current = structuredClone(S.queues[0]);
          snapshot = JSON.stringify(current);
          renderAll();
        },
      })
    ),
    buttons: [
      { label: 'Close' },
      { label: 'Stop', onClick: async () => (current.id && (await api.call('stopQueue', current.id)), false) },
      { label: 'Finish current', onClick: async () => (current.id && (await api.call('finishCurrentQueueItems', current.id)), toast('Queue will pause after active downloads finish', 'ok'), false) },
      { label: 'Start next', onClick: async () => (await api.call('startNext', (await save()).id), false) },
      { label: 'Start now', onClick: async () => (await api.call('startQueue', (await save()).id), false) },
      { label: 'Apply', primary: true, onClick: async () => (await save(), toast('Queue saved', 'ok'), false) },
    ],
  });
}

function openPowerCountdown({ action, queue }) {
  let left = 60;
  const big = h('div', { class: 'big-count', text: left });
  const verb = action === 'shutdown' ? 'shut down' : 'go to sleep';
  let done = false;
  const m = modal({
    title: action === 'shutdown' ? 'Shutting down' : 'Going to sleep',
    body: [h('p', { text: `Queue “${queue}” finished. As set in the scheduler, the computer will ${verb} in:` }), big],
    buttons: [{ label: 'Cancel' }, { label: `${action === 'shutdown' ? 'Shut down' : 'Sleep'} now`, danger: true, onClick: () => fire() }],
    onClose: () => clearInterval(t),
  });
  const fire = () => {
    if (done) return;
    done = true;
    api.call('powerAction', action);
  };
  const t = setInterval(() => {
    big.textContent = --left;
    if (left <= 0) {
      clearInterval(t);
      fire();
      m.close();
    }
  }, 1000);
}

async function openStats() {
  const body = h('div', {}, h('p', { class: 'hint', text: 'Loading statistics…' }));
  let closed = false;
  const draw = (st) => {
    if (closed || !st) return;
    const card = (title, big, lines) =>
      h('div', { class: 'stat-card' }, h('div', { class: 'sc-title', text: title }), h('div', { class: 'sc-big', text: big }), ...lines.map((l) => h('div', { class: 'sc-sub', text: l })));

    const s = st.session;
    const t = st.today;
    const l = st.lifetime;
    const maxDay = Math.max(1, ...st.dailyHistory.map((d) => d.bytes));
    const totalCatBytes = Math.max(1, st.byCategory.reduce((n, c) => n + c.bytes, 0));

    body.replaceChildren(
      h(
        'div',
        { class: 'stats-cards' },
        card('This session', fmt.bytes(s.bytes), [
          `${s.completed} completed`,
          `Peak ${fmt.speed(s.peakSpeed) || '—'} · Avg ${fmt.speed(s.avgSpeed) || '—'}`,
        ]),
        card('Today', fmt.bytes(t.bytes), [
          `${t.completed} completed`,
          `Peak ${fmt.speed(t.peakSpeed) || '—'}`,
        ]),
        card('All time', fmt.bytes(l.bytes), [
          `${l.completed} completed`,
          `Peak ${fmt.speed(l.peakSpeed) || '—'} · Avg ${fmt.speed(l.avgSpeed) || '—'}`,
        ])
      ),
      h(
        'div',
        { class: 'stats-section' },
        h('h4', { text: 'Last 7 days' }),
        h(
          'div',
          { class: 'stats-bars' },
          ...st.dailyHistory.map((d) => {
            const pct = d.bytes > 0 ? Math.max(6, Math.round((d.bytes / maxDay) * 100)) : 4;
            const bar = h('div', {
              class: `bar ${d.bytes > 0 ? '' : 'empty'}`,
              title: `${d.date}: ${fmt.bytes(d.bytes)} · ${d.completed} file(s)${d.peakSpeed ? ` · Peak ${fmt.speed(d.peakSpeed)}` : ''}`,
            });
            bar.style.height = `${pct}%`;
            return h('div', { class: 'stats-day' }, bar, h('span', { class: 'lbl', text: d.date.slice(5) }));
          })
        )
      ),
      h(
        'div',
        { class: 'stats-section' },
        h('h4', { text: 'By category' }),
        st.byCategory.length
          ? h(
              'div',
              { class: 'stats-cats' },
              ...st.byCategory.map((c) => {
                const pct = Math.round((c.bytes / totalCatBytes) * 100);
                const fill = h('i');
                fill.style.width = `${Math.max(2, pct)}%`;
                return h(
                  'div',
                  { class: 'stats-cat-row' },
                  h('span', { text: c.name, title: c.name }),
                  h('div', { class: 'stats-cat-bar' }, fill),
                  h('span', { class: 'stats-cat-val', text: `${fmt.bytes(c.bytes)} · ${c.completed} (${pct}%)` })
                );
              })
            )
          : h('div', { class: 'hint', text: 'No completed downloads recorded yet.' })
      )
    );
  };

  const refresh = () => api.call('stats').then(draw).catch(() => {}); // dialog may have closed before stats returned
  const timer = setInterval(() => {
    if (!closed && S.activeIds.size) refresh();
  }, 1500);

  modal({
    title: 'Download statistics',
    wide: true,
    body,
    footerLeft: h('button', {
      class: 'btn small danger',
      type: 'button',
      text: 'Reset stats',
      onClick: async () => {
        const ok = await confirmBox('Reset download statistics', 'Clear all session, daily, and lifetime download statistics?', { okLabel: 'Reset', danger: true });
        if (!ok) return;
        const next = await api.call('resetStats');
        draw(next);
        toast('Download statistics reset', 'ok');
      },
    }),
    buttons: [{ label: 'Close', primary: true }],
    onClose: () => {
      closed = true;
      clearInterval(timer);
    },
  });
  refresh();
}

function openWelcome() {
  modal({
    title: 'Welcome to Rea Download Manager',
    wide: true,
    body: h(
      'div',
      { class: 'welcome' },
      h('p', { text: 'You are ready to download. These three steps make browser capture and background downloads work smoothly.' }),
      h('ol', {},
        h('li', {}, h('b', { text: 'Choose where files go' }), h('span', { text: `Current folder: ${S.settings.downloadDir}` })),
        h('li', {}, h('b', { text: 'Install the browser extension' }), h('span', { text: 'Load the included extension in Chrome or Edge developer mode, then press “Pair with the app” in its popup.' })),
        h('li', {}, h('b', { text: 'Keep Rea DM in the tray' }), h('span', { text: 'Scheduled queues and browser capture continue while the window is closed.' }))
      )
    ),
    buttons: [
      { label: 'Open extension folder', onClick: async () => (await api.call('openExtensionDir'), false) },
      { label: 'Options', onClick: () => (openOptions(), true) },
      { label: 'Get started', primary: true, onClick: () => localStorage.setItem('rea-onboarded', '1') },
    ],
    onClose: () => localStorage.setItem('rea-onboarded', '1'),
  });
}

// ---------- events from the main process ----------

api.on((name, p) => {
  switch (name) {
    case 'item':
    case 'added':
      putItem(p);
      break;
    case 'items':
      for (const v of p) putItem(v);
      break;
    case 'added-many':
      for (const v of p) putItem(v);
      break;
    case 'removed': {
      const prev = S.items.get(p);
      if (prev) syncQueueIndex(p, prev.queueId || '', '');
      S.items.delete(p);
      S.activeIds.delete(p);
      speedHistory.delete(p);
      invalidateList({ sidebar: true });
      S.selected.delete(p);
      rowCache.delete(p);
      break;
    }
    case 'removed-many':
      for (const id of p) {
        const prev = S.items.get(id);
        if (prev) syncQueueIndex(id, prev.queueId || '', '');
        S.items.delete(id);
        S.activeIds.delete(id);
        speedHistory.delete(id);
        S.selected.delete(id);
        rowCache.delete(id);
      }
      invalidateList({ sidebar: true });
      break;
    case 'progress': {
      patchProgress(p);
      let totalSpd = 0;
      for (const v of p) {
        totalSpd += v.speed || 0;
        let hist = speedHistory.get(v.id);
        if (!hist) speedHistory.set(v.id, (hist = []));
        hist.push(v.speed || 0);
        if (hist.length > 60) hist.shift();
      }
      totalSpeedHistory.push(totalSpd);
      if (totalSpeedHistory.length > 40) totalSpeedHistory.shift();
      renderProgress(p);
      return;
    }
    case 'completed':
      putItem(p);
      if (S.settings?.showCompleteNotice) {
        toast(`Completed: ${p.filename}`, 'ok', {
          duration: 6000,
          actions: [
            { label: 'Open', onClick: () => api.call('openFile', p.id) },
            { label: 'Folder', onClick: () => api.call('showInFolder', p.id) },
          ],
        });
      }
      break;
    case 'checksum':
      putItem(p);
      if (p.checksum?.status === 'mismatch') {
        toast(`Checksum mismatch for ${p.filename} (${String(p.checksum.algorithm || '').toUpperCase()})`, 'error', {
          duration: 12000,
          action: {
            label: 'Inspect',
            onClick: () => ((S.selected = new Set([p.id])), (S.detailsClosed = false), render()),
          },
        });
      }
      break;
    case 'extracted':
      putItem(p);
      toast(`Extracted ${p.filename}`, 'ok', {
        action: { label: 'Show folder', onClick: () => api.call('showInFolder', p.id) },
      });
      break;
    case 'throttle':
      S.throttle = p;
      renderStatus();
      renderToolbar();
      return;
    case 'queues':
      S.queues = p;
      break;
    case 'settings':
      S.settings = p;
      applyAppearance(p);
      Promise.all([
        api.call('throttleState').catch(() => S.throttle), // best-effort throttle sync
        api.call('queues').catch(() => S.queues), // best-effort queue refresh
      ]).then(([th, q]) => {
        S.throttle = th;
        S.queues = q;
        render();
      });
      return;
    case 'capture':
      // Stream manifests and video pages need yt-dlp, not a plain file download.
      if (isVideoPage(p.url)) openMedia({ url: p.url, kind: 'page', referer: p.referer, userAgent: p.userAgent, source: p.source });
      else openFileInfo(p);
      break;
    case 'links':
      openLinks(p);
      break;
    case 'menu':
      if (act[p]) act[p]();
      break;
    case 'toast':
      toast(p.text, p.kind, { duration: p.duration });
      break;
    case 'media':
      openMedia(p);
      break;
    case 'tools-progress': {
      const el = document.getElementById(`toolProg-${p.name}`);
      if (el) el.textContent = toolProgressText(p);
      return;
    }
    case 'capture-status': {
      if (p.error && p.error !== S.capture?.error) toast(`Browser capture off: ${p.error}`, 'error');
      S.capture = p;
      break;
    }
    case 'pair':
      onPairEvent(p);
      return;
    case 'select':
      S.selected = new Set([p]);
      S.detailsClosed = false;
      break;
    case 'power-countdown':
      openPowerCountdown(p);
      break;
  }
  render();
});

addEventListener('resize', () => {
  const sel = selectedItems();
  if (sel.length === 1 && !S.detailsClosed) {
    drawSegments(sel[0]);
    drawSpeedSpark(sel[0]);
  }
});

addEventListener('online', () => {
  api.call('networkOnline').catch(() => {}); // main process may ignore when auto-resume is off
});

(async function init() {
  const [settings, capture, queues, list, throttle] = await Promise.all([
    api.call('settings'),
    api.call('captureStatus'),
    api.call('queues'),
    api.call('list'),
    api.call('throttleState').catch(() => null), // optional on older backends
  ]);
  S.settings = settings;
  S.throttle = throttle;
  applyAppearance(settings);
  applyColumnPrefs();
  S.capture = capture;
  S.queues = queues;
  if (S.filter.kind === 'queue' && !queues.some((q) => q.id === S.filter.id)) S.filter = { kind: 'all' };
  if (S.filter.kind === 'cat' && !settings.categories.some((c) => c.id === S.filter.id)) S.filter = { kind: 'all' };
  for (const v of list) putItem(v);
  render();
  // A browser may have asked to pair before this window existed (started by
  // the extension, or reloaded): show its request now.
  const waiting = await api.call('pairingRequests');
  if (waiting.length) openPairing(waiting[waiting.length - 1]);
  else if (!localStorage.getItem('rea-onboarded')) setTimeout(openWelcome, 250);
})();
