'use strict';

// Talks to the Rea Download Manager app on 127.0.0.1. The app must be paired
// first (a code shown in the app, typed in the popup); every request then
// carries the token it gave us.

const DEFAULT_PORT = 47831;
const PORT_SCAN = [47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840];
const EXT_PROTOCOL = 2; // what this extension speaks
const MIN_APP_PROTOCOL = 2; // the oldest app it works with
const VERSION = chrome.runtime.getManifest().version;
const PASS_THROUGH_TTL_MS = 60000;
const MAX_PASS_THROUGH = 200;
const POLL_MS = 1500;
const SPEED_SAMPLES = 40;
const RELEASES = 'https://github.com/gungunfebrianza/RDM-rea-download-manager/releases';

let appInfo = null; // last /ping answer
let appState = 'offline'; // offline | unpaired | appTooOld | extTooOld | ready
let appInfoAt = 0;
let pingInFlight = null;
const passThrough = new Map(); // url -> expiresAt (stays in the browser once)

// ---------- small helpers ----------

const ignore = () => {}; // for calls whose failure leaves nothing to do (closed tab, pages that refuse scripts)

function prunePassThrough(now = Date.now()) {
  for (const [u, exp] of passThrough) {
    if (exp <= now) passThrough.delete(u);
  }
  while (passThrough.size > MAX_PASS_THROUGH) {
    passThrough.delete(passThrough.keys().next().value);
  }
}

function markPassThrough(url) {
  const now = Date.now();
  prunePassThrough(now);
  passThrough.delete(url);
  passThrough.set(url, now + PASS_THROUGH_TTL_MS);
}

function takePassThrough(url) {
  const now = Date.now();
  prunePassThrough(now);
  const exp = passThrough.get(url);
  if (!exp) return false;
  passThrough.delete(url);
  return exp > now;
}

/** Give a download back to the browser without capturing it again. */
function downloadInBrowser(url) {
  markPassThrough(url);
  return Promise.resolve(chrome.downloads.download({ url })).catch(() => passThrough.delete(url));
}

async function prefs() {
  return chrome.storage.local.get({ enabled: true, port: DEFAULT_PORT, token: '', ask: false, autoLaunch: true });
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

function sizeText(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`; // 2.4 MB, 100 KB
}

function browserName() {
  const ua = navigator.userAgent;
  const name = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /OPR\//.test(ua) ? 'Opera' : /Brave/.test(ua) ? 'Brave' : 'Chrome';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux|X11/.test(ua) ? 'Linux' : '';
  return os ? `${name} on ${os}` : name;
}

// ---------- talking to the app ----------

class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

async function call(method, path, body, { port, timeout = 5000 } = {}) {
  const p = await prefs();
  const headers = { 'X-Rea-Extension': `${VERSION}; protocol=${EXT_PROTOCOL}` };
  if (p.token) headers.Authorization = `Bearer ${p.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${port || p.port}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new AppError('Rea DM is not running', 'offline');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    await chrome.storage.local.remove('token');
    setState('unpaired');
    throw new AppError('Pair the extension with Rea DM first', 'unpaired');
  }
  if (res.status === 426) {
    setState('extTooOld');
    throw new AppError('Update the Rea DM browser extension', 'extTooOld');
  }
  if (!res.ok) throw new AppError(data.error || `Rea DM answered ${res.status}`, 'error');
  return data;
}

const post = (path, body) => call('POST', path, body);

function stateOf(info) {
  if (!info || info.app !== 'rea-dm') return 'offline';
  if ((info.protocol || 1) < MIN_APP_PROTOCOL) return 'appTooOld';
  if (EXT_PROTOCOL < (info.minExtensionProtocol || 1)) return 'extTooOld';
  if (!info.paired) return 'unpaired';
  return 'ready';
}

function setState(state) {
  if (state === appState) return;
  appState = state;
  drawToolbar();
  if (state === 'ready' && popups.size) startPolling(); // just paired with the popup open
}

async function ping(force = false) {
  if (!force && appInfoAt && Date.now() - appInfoAt < 15000) return appState === 'ready' ? appInfo : null;
  if (pingInFlight) return pingInFlight;
  pingInFlight = (async () => {
    let info = null;
    try {
      info = await call('GET', '/ping', undefined, { timeout: 1500 });
    } catch {} // offline: info stays null
    const state = stateOf(info);
    // The app forgot us (removed in Options): drop the dead token.
    if (state === 'unpaired' && (await prefs()).token) await chrome.storage.local.remove('token');
    appInfo = info;
    appInfoAt = Date.now();
    setState(state);
    if (info?.stats) setStats(info.stats);
    return state === 'ready' ? info : null;
  })().finally(() => {
    pingInFlight = null;
  });
  return pingInFlight;
}

/** Find the app on another port (it was changed in Options). Saves the port that answers. */
async function detectPort() {
  const answers = await Promise.all(
    PORT_SCAN.map((port) =>
      call('GET', '/ping', undefined, { port, timeout: 800 }).then(
        (info) => (info?.app === 'rea-dm' ? port : 0),
        () => 0
      )
    )
  );
  const port = answers.find(Boolean);
  if (port) await chrome.storage.local.set({ port });
  await ping(true);
  return port || 0;
}

/** Start the app through its rea-dm:// link and wait for it to answer. */
let launching = null;
async function launchApp() {
  launching ||= (async () => {
    const tab = await chrome.tabs.create({ url: 'rea-dm://open', active: true }).catch(() => null);
    let info = null;
    for (let i = 0; i < 20 && !info; i++) {
      await new Promise((r) => setTimeout(r, 750));
      info = await ping(true);
      if (!info && appState !== 'offline') break; // it is running, but needs pairing or an update
    }
    // The protocol tab stays blank once the app took the link.
    if (tab?.id) chrome.tabs.remove(tab.id).catch(ignore);
    return info;
  })().finally(() => {
    launching = null;
  });
  return launching;
}

/** For something the person asked for: start the app if needed, then explain anything else. */
async function ensureApp() {
  let info = await ping(true);
  if (!info && appState === 'offline' && (await prefs()).autoLaunch) info = await launchApp();
  if (info) return info;
  const why = {
    offline: 'Rea DM is not running',
    unpaired: 'Pair the extension with Rea DM first (open this extension’s popup)',
    appTooOld: 'Update the Rea DM app: it is older than this extension',
    extTooOld: 'Update the Rea DM browser extension',
  };
  throw new AppError(why[appState] || 'Rea DM is not available', appState);
}

// ---------- pairing ----------

async function pairStart() {
  await ping(true);
  if (appState === 'offline') throw new AppError('Start Rea DM first', 'offline');
  return post('/pair/request', { name: browserName() });
}

async function pairConfirm(requestId, code) {
  const { token } = await post('/pair/confirm', { requestId, code });
  await chrome.storage.local.set({ token });
  await ping(true);
  return { paired: appState === 'ready' };
}

// ---------- logins and request facts the downloads need ----------

async function cookieHeader(url) {
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

// The login header a site's own pages sent (Bearer or Basic), per host, kept in
// memory only and handed over only for downloads from that same host. Off
// unless the person turns on "Pass site sign-ins" in the popup: until then the
// headers are not even looked at.
const AUTH_TTL_MS = 30 * 60 * 1000;
const authByHost = new Map(); // host -> { value, at }
let useLogins = false;
chrome.storage.local.get({ useLogins: false }).then((p) => (useLogins = !!p.useLogins), ignore); // stays off if storage fails
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.useLogins) return;
  useLogins = !!changes.useLogins.newValue;
  if (!useLogins) authByHost.clear();
});
function rememberAuth(details) {
  if (!useLogins) return;
  const h = details.requestHeaders?.find((x) => x.name.toLowerCase() === 'authorization');
  if (!h || !/^(Bearer|Basic) /.test(h.value)) return;
  const host = hostOf(details.url);
  if (!host) return;
  authByHost.delete(host);
  authByHost.set(host, { value: h.value, at: Date.now() });
  while (authByHost.size > 50) authByHost.delete(authByHost.keys().next().value);
}
function authFor(url) {
  if (!useLogins) return undefined;
  const a = authByHost.get(hostOf(url));
  return a && Date.now() - a.at < AUTH_TTL_MS ? a.value : undefined;
}

// Form posts that turn into downloads: the app cannot repeat a POST, so they stay in the browser.
const posted = new Map(); // url -> at
function rememberPost(details) {
  if (details.method !== 'POST') return;
  posted.set(details.url, Date.now());
  for (const [u, at] of posted) if (Date.now() - at > 60000) posted.delete(u);
}

const filter = { urls: ['http://*/*', 'https://*/*'] };
try {
  // "extraHeaders" is Chrome only; Firefox shows every header without it.
  chrome.webRequest.onBeforeSendHeaders.addListener(rememberAuth, { ...filter, types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other'] }, ['requestHeaders', 'extraHeaders']);
} catch {
  chrome.webRequest.onBeforeSendHeaders.addListener(rememberAuth, { ...filter, types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other'] }, ['requestHeaders']);
}
chrome.webRequest.onBeforeRequest.addListener(rememberPost, { ...filter, types: ['main_frame', 'sub_frame'] });

// ---------- modifier clicks from pages (Alt: keep in browser, Shift: choose first) ----------

// Memory only, on purpose: the click message and the download it starts arrive
// within milliseconds, each event keeps the worker awake, and a record is
// useless after 10 seconds anyway.
const clicks = new Map(); // url -> { alt, shift, tabId, at }
function takeClick(...urls) {
  for (const [u, c] of clicks) if (Date.now() - c.at > 10000) clicks.delete(u);
  for (const u of urls) {
    const c = u && clicks.get(u);
    if (c) {
      clicks.delete(u);
      return c;
    }
  }
  return null;
}

// ---------- in-page notices ----------

// A notice's buttons are kept as data in session storage, not as functions in
// memory: Chrome stops an idle worker after about 30 seconds, and a button
// pressed after that must still work. Session storage lives in memory, is
// cleared when the browser closes, and pages cannot read it. Cookies and login
// headers are not stored; they are read again when the button runs.
// op: ['control', { id, action }] | ['undo', { id, url }] | ['browser', { url }] | ['again', { body, tabId }]
//     | ['launch', {}] | ['releases', {}]
const TOAST_KEEP_MS = 30000; // a button keeps working this long after its notice closes

async function saveToastOps(id, ops, until) {
  const { toasts = {} } = await chrome.storage.session.get('toasts');
  const now = Date.now();
  for (const [k, t] of Object.entries(toasts)) if (t.until < now) delete toasts[k];
  toasts[id] = { until, ops };
  await chrome.storage.session.set({ toasts });
}

async function takeToastOp(id, key) {
  const { toasts = {} } = await chrome.storage.session.get('toasts');
  const t = toasts[id];
  if (!t || t.until < Date.now() || !t.ops[key]) return null;
  delete toasts[id];
  await chrome.storage.session.set({ toasts });
  return t.ops[key];
}

async function runToastOp([kind, arg]) {
  switch (kind) {
    case 'control':
      return post('/control', arg);
    case 'undo': {
      const r = await post('/control', { id: arg.id, action: 'undo' });
      return downloadInBrowser(r.url || arg.url);
    }
    case 'browser':
      return downloadInBrowser(arg.url);
    case 'launch':
      return launchApp();
    case 'releases':
      return chrome.tabs.create({ url: RELEASES });
    case 'again': {
      const body = { ...arg.body, cookies: await cookieHeader(arg.body.url), authorization: authFor(arg.body.url), force: true };
      return afterAdd(await post('/add', body), body, arg.tabId);
    }
  }
  throw new Error('Unknown button');
}

async function targetTab(tabId) {
  if (tabId >= 0) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) return tab;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

/**
 * A small notice in the page, bottom right: text, optional buttons, closes itself.
 * actions: [{ label, op }], op as for runToastOp. Falls back to a toolbar badge flash on pages that refuse scripts.
 */
async function notice(tabId, { text, detail = '', kind = 'ok', actions = [], ms = 4500 }) {
  const tab = await targetTab(tabId);
  const id = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  if (actions.length) {
    await saveToastOps(id, Object.fromEntries(actions.map((a, i) => [String(i), a.op])), Date.now() + ms + TOAST_KEEP_MS).catch(ignore); // without storage the buttons answer "expired"
  }
  const shown =
    tab?.id >= 0 &&
    /^https?:/.test(tab.url || '') &&
    (await chrome.scripting
      .executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['toast.js'] })
      .then(() =>
        chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          args: [{ id, text, detail, kind, ms, actions: actions.map((a, i) => ({ key: String(i), label: a.label })) }],
          func: (opts) => window.__reaDmToast?.(opts),
        })
      )
      .then(() => true, () => false));
  if (!shown) flashBadge(kind === 'error' ? '!' : '✓', kind === 'error' ? '#e5484d' : '#3dd68c');
}

function flashBadge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color }).catch(ignore);
  chrome.action.setBadgeText({ text }).catch(ignore);
  setTimeout(drawToolbar, 2500);
}

// ---------- browser download capture ----------

function extOf(path) {
  const m = /\.([a-z0-9]{1,6})$/i.exec(path || '');
  return m ? m[1].toLowerCase() : '';
}

function wildcard(pattern, host) {
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(host);
}

function nameFrom(item) {
  const fromFile = (item.filename || '').split(/[\\/]/).pop();
  if (fromFile) return fromFile;
  try {
    return decodeURIComponent(new URL(item.finalUrl || item.url).pathname.split('/').pop());
  } catch {
    return '';
  }
}

/**
 * { capture: true } or { capture: false, note? }. A note explains why a file the
 * person would expect in Rea DM stayed in the browser.
 */
function decide(item, cfg) {
  const url = item.finalUrl || item.url;
  const wanted = (cfg.captureExts || []).includes(extOf(nameFrom(item)));
  if (/^(blob|data):/i.test(url)) return { capture: false, note: wanted ? 'the page made this file itself' : '' };
  if (!/^https?:/i.test(url)) return { capture: false }; // file:, ftp: stay in the browser
  if (item.byExtensionId === chrome.runtime.id) return { capture: false };
  if (takePassThrough(url) || takePassThrough(item.url)) return { capture: false };
  if (!cfg.captureEnabled || !wanted) return { capture: false };
  if (posted.has(item.url) || posted.has(url)) return { capture: false, note: 'it came from a form, which only the browser can send again' };
  const host = hostOf(url);
  if ((cfg.captureSkipSites || []).some((s) => wildcard(s, host))) return { capture: false };
  const min = (cfg.captureMinSizeKB || 0) * 1024;
  if (min && item.totalBytes > 0 && item.totalBytes < min) return { capture: false, note: `under ${sizeText(min)}` };
  return { capture: true };
}

// A failed link waiting for a fresh copy from its page: { id, tabId, filename, until }.
// In session storage: the person may take minutes to find the button again, and
// the worker would be stopped and restarted meanwhile.
const getRefreshWatch = () => chrome.storage.session.get('refreshWatch').then((r) => r.refreshWatch || null, () => null);
const setRefreshWatch = (w) => (w ? chrome.storage.session.set({ refreshWatch: w }) : chrome.storage.session.remove('refreshWatch')).catch(ignore); // best effort, like the other session state

chrome.downloads.onCreated.addListener(async (item) => {
  const p = await prefs();
  if (!p.enabled) return;
  const url = item.finalUrl || item.url;
  const click = takeClick(item.url, item.finalUrl);
  if (click?.alt) return; // Alt+click: this one stays in the browser

  const info = await ping();
  if (!info) return;

  const watch = await getRefreshWatch();
  if (watch && Date.now() < watch.until && /^https?:/i.test(url) && (nameFrom(item) === watch.filename || click?.tabId === watch.tabId)) {
    await setRefreshWatch(null);
    await chrome.downloads.cancel(item.id).catch(ignore);
    await chrome.downloads.erase({ id: item.id }).catch(ignore);
    try {
      await post('/refresh', { id: watch.id, url, referer: item.referrer || '', cookies: await cookieHeader(url), userAgent: navigator.userAgent, authorization: authFor(url) });
      notice(watch.tabId, { text: 'Fresh link sent to Rea DM', detail: 'The download continues where it stopped.' });
      startPolling();
    } catch (e) {
      notice(watch.tabId, { text: 'Could not refresh the link', detail: e.message, kind: 'error' });
    }
    return;
  }

  const verdict = decide(item, info.capture || {});
  if (!verdict.capture) {
    if (verdict.note) notice(click?.tabId, { text: 'Kept in the browser', detail: `${nameFrom(item) || 'This file'}: ${verdict.note}.`, kind: 'info' });
    return;
  }

  await chrome.downloads.cancel(item.id).catch(ignore); // already finished or removed by the browser
  await chrome.downloads.erase({ id: item.id }).catch(ignore); // already finished or removed by the browser
  const body = {
    url,
    referer: item.referrer || '',
    pageUrl: item.referrer || '',
    cookies: await cookieHeader(url),
    userAgent: navigator.userAgent,
    authorization: authFor(url),
    filename: nameFrom(item) || undefined,
    size: item.totalBytes > 0 ? item.totalBytes : undefined,
    mime: item.mime || '',
    ask: !!(click?.shift || p.ask) || undefined,
  };
  let res;
  try {
    res = await post('/add', body);
  } catch (e) {
    // The app went away between ping and hand-off: give the download back to the browser.
    downloadInBrowser(url);
    notice(click?.tabId, { text: 'Kept in the browser', detail: e.message, kind: 'error' });
    return;
  }
  afterAdd(res, body, click?.tabId);
});

/** Tell the person what happened to a hand-off, with a way back. */
function afterAdd(res, body, tabId) {
  const name = body.filename || hostOf(body.url);
  if (res.duplicate) {
    const d = res.duplicate;
    const status = d.status === 'completed' ? 'already downloaded' : d.status === 'error' ? 'failed before' : 'already in the list';
    notice(tabId, {
      text: `${d.filename}: ${status}`,
      kind: 'info',
      ms: 9000,
      actions: [
        d.status === 'completed' ? { label: 'Open', op: ['control', { id: d.id, action: 'open' }] } : { label: 'Show', op: ['control', { id: d.id, action: 'show' }] },
        { label: 'Download again', op: ['again', { body: { ...body, cookies: undefined, authorization: undefined, force: undefined }, tabId }] },
        { label: 'Use browser', op: ['browser', { url: body.url }] },
      ],
    });
    return;
  }
  if (res.dialog) {
    notice(tabId, { text: 'Sent to Rea DM', detail: `${name}: choose where to save it in the app.` });
    return;
  }
  notice(tabId, {
    text: 'Sent to Rea DM',
    detail: res.filename || name,
    actions: res.id ? [{ label: 'Undo', op: ['undo', { id: res.id, url: body.url }] }] : [],
  });
  startPolling();
}

// ---------- download progress from the app (toolbar icon, popup) ----------

let snapshot = { stats: { active: 0, speed: 0, progress: null }, items: [] };
let samples = [];
let pollTimer = 0;
const popups = new Set();

function setStats(stats) {
  snapshot.stats = stats;
  drawToolbar();
}

// The app holds /downloads open until its list changes (long polling), so an
// update shows at once and an idle popup costs a request every 20 seconds.
const WAIT_MS = 20000;
const MIN_GAP_MS = 500; // at most two requests a second while files download

async function pollOnce(wait = 0) {
  try {
    const since = wait && snapshot.rev ? `?since=${snapshot.rev}&wait=${wait}` : '';
    snapshot = await call('GET', `/downloads${since}`, undefined, { timeout: wait + 3000 });
    samples.push(snapshot.stats.speed || 0);
    if (samples.length > SPEED_SAMPLES) samples = samples.slice(-SPEED_SAMPLES);
    setState('ready');
  } catch (e) {
    if (e.code === 'offline') setState('offline');
    snapshot = { stats: { active: 0, speed: 0, progress: null }, items: snapshot.items }; // no rev: ask afresh next time
  }
  drawToolbar();
  for (const port of popups) port.postMessage({ type: 'downloads', snapshot, samples, state: appState });
  chrome.storage.session.set({ samples }).catch(ignore); // the sparkline survives a worker restart
  return snapshot;
}

/** Poll while something downloads or a popup is open; stop when both are over. */
function startPolling() {
  if (pollTimer) return;
  const loop = async () => {
    const started = Date.now();
    const snap = await pollOnce(snapshot.rev ? WAIT_MS : 0);
    // Unpaired or a version mismatch does not fix itself: asking again every
    // 1.5 s only collects refusals. Pairing or an update restarts it (setState).
    // Offline keeps going while a popup is open: the app may be starting.
    const stuck = appState !== 'ready' && appState !== 'offline';
    // An app without long polling (no rev) answers at once: pace those requests.
    const delay = snap.rev ? Math.max(0, MIN_GAP_MS - (Date.now() - started)) : POLL_MS;
    pollTimer = !stuck && (snap.stats.active > 0 || popups.size) ? setTimeout(loop, delay) : 0;
  };
  pollTimer = setTimeout(loop, 300);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup' || port.sender?.id !== chrome.runtime.id) return;
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  chrome.storage.session
    .get('samples')
    .then(({ samples: saved }) => {
      if (!samples.length && Array.isArray(saved)) samples = saved;
    })
    .catch(ignore)
    .finally(() => port.postMessage({ type: 'downloads', snapshot, samples, state: appState }));
  startPolling();
});

// Wake now and then to keep the toolbar icon honest about the app.
chrome.alarms?.create('rea-dm-tick', { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener(async (a) => {
  if (a.name !== 'rea-dm-tick') return;
  const info = await ping(true);
  if (info?.stats?.active > 0) startPolling();
});
chrome.runtime.onStartup.addListener(() => ping(true));

// ---------- toolbar icon ----------

const COLORS = { ready: '#2f80ed', offline: '#7d8597', unpaired: '#d99a00', appTooOld: '#d99a00', extTooOld: '#d99a00' };

/** The Rea DM mark, tinted by state, with a progress ring while downloading. */
function iconImage(size, state, progress) {
  const c = new OffscreenCanvas(size, size);
  const g = c.getContext('2d');
  const s = size / 32;
  const ring = progress != null;
  const inset = ring ? 3 * s : 0;
  g.fillStyle = COLORS[state] || COLORS.offline;
  g.beginPath();
  g.roundRect(inset, inset, size - 2 * inset, size - 2 * inset, (ring ? 6 : 7) * s);
  g.fill();
  g.fillStyle = '#fff';
  const k = (size - 2 * inset) / size;
  const at = (v) => inset + v * s * k;
  g.beginPath();
  g.moveTo(at(13), at(6));
  g.lineTo(at(19), at(6));
  g.lineTo(at(19), at(15));
  g.lineTo(at(24), at(15));
  g.lineTo(at(16), at(23));
  g.lineTo(at(8), at(15));
  g.lineTo(at(13), at(15));
  g.closePath();
  g.fill();
  g.fillRect(at(8), at(25), 16 * s * k, 2.2 * s * k);
  if (state === 'offline') {
    g.strokeStyle = '#fff';
    g.lineWidth = 2.4 * s;
    g.beginPath();
    g.moveTo(at(6), at(27));
    g.lineTo(at(26), at(5));
    g.stroke();
  }
  if (ring) {
    const r = size / 2 - 1.5 * s;
    g.lineWidth = 2.6 * s;
    g.strokeStyle = 'rgba(125,133,151,.45)';
    g.beginPath();
    g.arc(size / 2, size / 2, r, 0, Math.PI * 2);
    g.stroke();
    g.strokeStyle = '#3dd68c';
    g.beginPath();
    g.arc(size / 2, size / 2, r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.03, progress));
    g.stroke();
  }
  return g.getImageData(0, 0, size, size);
}

let lastIcon = '';
function drawToolbar() {
  const { active = 0, progress = null } = snapshot.stats || {};
  const ring = appState === 'ready' && active > 0 ? progress ?? 0 : null;
  const key = `${appState}:${ring == null ? '-' : Math.round(ring * 40)}`;
  if (key !== lastIcon && typeof OffscreenCanvas !== 'undefined') {
    lastIcon = key;
    try {
      chrome.action.setIcon({ imageData: { 16: iconImage(16, appState, ring), 32: iconImage(32, appState, ring) } }).catch(ignore);
    } catch {} // a browser without OffscreenCanvas 2D keeps the packaged icon
  }
  const text = appState === 'offline' ? 'off' : appState !== 'ready' ? '!' : active > 0 ? String(active) : '';
  const color = appState === 'ready' ? '#1f9d55' : appState === 'offline' ? '#7d8597' : '#d99a00';
  chrome.action.setBadgeBackgroundColor({ color }).catch(ignore);
  chrome.action.setBadgeText({ text }).catch(ignore);
  const title = {
    ready: active > 0 ? `Rea DM: ${active} downloading` : 'Rea DM: connected',
    offline: 'Rea DM is not running',
    unpaired: 'Rea DM: pair the extension with the app',
    appTooOld: 'Rea DM: update the app',
    extTooOld: 'Rea DM: update the extension',
  };
  chrome.action.setTitle({ title: title[appState] || 'Rea Download Manager' }).catch(ignore);
}

// ---------- video and stream detection ----------

// Pages where the video comes from a site extractor (yt-dlp) rather than a URL
// we can see in the network: their players stream in small encrypted-URL chunks.
const VIDEO_SITES = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|reddit\.com|bilibili\.com|soundcloud\.com)$/i;
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|avi|wmv|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const FRAGMENT = /\.(ts|m4s|m4f|cmfv|cmfa)$|[/_.-](seg|segment|frag|fragment|chunk)[-_]?\d+/i;
const MIN_MEDIA_BYTES = 512 * 1024;
const PER_TAB = 30;

const found = new Map(); // tabId -> [{ url, kind, mime, size, at }]
let restored = null;

function isVideoSite(url) {
  try {
    return VIDEO_SITES.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function restore() {
  restored ||= chrome.storage.session
    .get('found')
    .then(({ found: saved }) => {
      for (const [k, v] of Object.entries(saved || {})) if (!found.has(+k)) found.set(+k, v);
    })
    .catch(ignore); // session storage unavailable: start with an empty list
  return restored;
}

// Write immediately: MV3 service workers may suspend before a debounced timer fires.
function persist() {
  return chrome.storage.session.set({ found: Object.fromEntries(found) }).catch(ignore); // best effort; the in-memory list still works
}

// Streams found on a tab show on that tab only; null falls back to the global (downloads) badge.
function badge(tabId) {
  const n = (found.get(tabId) || []).length;
  if (n) chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f80ed' }).catch(ignore); // the tab closed meanwhile
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : null }).catch(ignore); // the tab closed meanwhile
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function classify(details) {
  const url = details.url;
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return null;
  const mime = header(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  const maybeMediaMime = /^(video|audio)\//.test(mime) || /mpegurl|dash\+xml/.test(mime);
  if (!maybeMediaMime && !/\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|flv|avi|wmv|mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|$)/i.test(url)) {
    return null;
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (/(^|\.)googlevideo\.com$/i.test(u.hostname)) return null; // YouTube chunks: use the page instead
  const path = u.pathname;
  if (/mpegurl/.test(mime) || /\.m3u8$/i.test(path)) return { kind: 'hls', mime: mime || 'application/x-mpegurl', size: 0 };
  if (/dash\+xml/.test(mime) || /\.mpd$/i.test(path)) return { kind: 'dash', mime: mime || 'application/dash+xml', size: 0 };
  const isMedia = /^(video|audio)\//.test(mime) || (MEDIA_EXT.test(path) && !/text|html|json/.test(mime));
  if (!isMedia || FRAGMENT.test(path) || /mp2t|iso.segment/.test(mime)) return null;
  const range = /\/(\d+)\s*$/.exec(header(details.responseHeaders, 'content-range'));
  const size = range ? +range[1] : +header(details.responseHeaders, 'content-length') || 0;
  if (size && size < MIN_MEDIA_BYTES) return null;
  return { kind: 'file', mime, size };
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode >= 400) return;
    const hit = classify(details);
    if (!hit) return;
    restore().then(() => {
      const list = found.get(details.tabId) || [];
      const key = details.url.replace(/([?&])(range|bytestart|byteend)=[^&]*/gi, '$1');
      if (list.some((x) => x.key === key)) return;
      list.push({ ...hit, url: details.url, key, at: Date.now() });
      while (list.length > PER_TAB) list.shift();
      found.set(details.tabId, list);
      badge(details.tabId);
      persist();
    });
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'object', 'other'] },
  ['responseHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url) return;
  restore().then(() => {
    if (!found.has(tabId)) return;
    found.delete(tabId);
    badge(tabId);
    persist();
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  getRefreshWatch().then((w) => w?.tabId === tabId && setRefreshWatch(null));
  // A worker woken by this event has an empty map: load first, or the saved entry survives.
  restore().then(() => {
    if (!found.has(tabId)) return;
    found.delete(tabId);
    persist();
  });
});

async function sendMedia({ kind, pageUrl, mediaUrl = '', title = '' }) {
  const info = await ensureApp();
  const target = mediaUrl || pageUrl;
  const body = { kind, pageUrl, mediaUrl, title, referer: pageUrl, userAgent: navigator.userAgent };
  if (kind === 'file') body.cookies = await cookieHeader(target);
  else if (info.capture?.mediaUseCookies) body.cookieList = await chrome.cookies.getAll({ url: target }).catch(() => []);
  return post('/media', body);
}

/** Best guess for "the video on this page". */
async function pickForTab(tab, frameUrl = '', src = '') {
  const where = frameUrl || tab.url;
  if (isVideoSite(where)) return { kind: 'page', pageUrl: where, title: tab.title };
  if (isVideoSite(tab.url)) return { kind: 'page', pageUrl: tab.url, title: tab.title };
  if (/^https?:/i.test(src) && !FRAGMENT.test(src)) {
    if (/\.m3u8(\?|$)/i.test(src)) return { kind: 'hls', pageUrl: tab.url, mediaUrl: src, title: tab.title };
    if (/\.mpd(\?|$)/i.test(src)) return { kind: 'dash', pageUrl: tab.url, mediaUrl: src, title: tab.title };
    return { kind: 'file', pageUrl: tab.url, mediaUrl: src, title: tab.title };
  }
  // blob: sources come from MediaSource; the manifest the player fetched is the real address.
  await restore();
  const list = (found.get(tab.id) || []).slice().reverse();
  const stream = list.find((x) => x.kind === 'hls' || x.kind === 'dash');
  if (stream) return { kind: stream.kind, pageUrl: tab.url, mediaUrl: stream.url, title: tab.title };
  const file = list.filter((x) => x.kind === 'file').sort((a, b) => b.size - a.size)[0];
  if (file) return { kind: 'file', pageUrl: tab.url, mediaUrl: file.url, title: tab.title };
  return { kind: 'page', pageUrl: tab.url, title: tab.title };
}

// ---------- context menus and keyboard shortcuts ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'link', title: 'Download link', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'linkAsk', title: 'Download link… (choose where)', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'media', title: 'Download this video or audio', contexts: ['video', 'audio'] });
    chrome.contextMenus.create({ id: 'image', title: 'Download image', contexts: ['image'] });
    chrome.contextMenus.create({ id: 'pageVideo', title: 'Download the video on this page', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'all', title: 'Pick links to download…', contexts: ['page', 'selection'] });
  });
  ping(true);
});

async function sendOne(url, tab, { ask = false } = {}) {
  await ensureApp();
  const body = {
    url,
    referer: tab?.url || '',
    pageUrl: tab?.url || '',
    cookies: await cookieHeader(url),
    userAgent: navigator.userAgent,
    authorization: authFor(url),
    ask: ask || (await prefs()).ask || undefined,
  };
  afterAdd(await post('/add', body), body, tab?.id);
}

/** Open the link picker on the page; it sends the chosen links back with "pickedLinks". */
async function pickLinks(tab, selectionOnly = false) {
  await ensureApp();
  await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, args: [selectionOnly], func: (sel) => (window.__reaDmPickerArgs = { selectionOnly: sel }) });
  await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['picker.js'] });
}

async function sendLinks(tab, links) {
  await ensureApp();
  // Cookies per host, so links on other sites get the right session.
  const hosts = [...new Set(links.map((l) => new URL(l.url).origin))].slice(0, 30);
  const cookieMap = {};
  for (const origin of hosts) cookieMap[new URL(origin).host] = await cookieHeader(origin + '/');
  const r = await post('/links', { links, referer: tab.url, title: tab.title, userAgent: navigator.userAgent, cookieMap });
  notice(tab.id, { text: `${links.length} link${links.length === 1 ? '' : 's'} sent to Rea DM`, detail: 'Pick what to download in the app.' });
  return r;
}

/** Errors from things the person clicked: say it in the page, with a fix where there is one. */
function report(tab, e) {
  const actions = [];
  if (e.code === 'offline') actions.push({ label: 'Start Rea DM', op: ['launch', {}] });
  if (e.code === 'appTooOld') actions.push({ label: 'Get the update', op: ['releases', {}] });
  notice(tab?.id, { text: 'Rea DM', detail: e.message, kind: 'error', actions, ms: 8000 });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const id = info.menuItemId;
  const run =
    id === 'link' || id === 'linkAsk'
      ? isVideoSite(info.linkUrl)
        ? sendMedia({ kind: 'page', pageUrl: info.linkUrl })
        : sendOne(info.linkUrl, tab, { ask: id === 'linkAsk' })
      : id === 'image'
        ? sendOne(info.srcUrl, tab)
        : id === 'media' || id === 'pageVideo'
          ? pickForTab(tab, info.frameUrl, id === 'media' ? info.srcUrl : '').then(sendMedia)
          : pickLinks(tab, !!info.selectionText);
  run.catch((e) => report(tab, e));
});

chrome.commands?.onCommand.addListener(async (command, tab) => {
  tab ||= (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!tab || !/^https?:/.test(tab.url || '')) return;
  const run = command === 'page-video' ? pickForTab(tab).then(sendMedia).then(() => notice(tab.id, { text: 'Video sent to Rea DM' })) : command === 'pick-links' ? pickLinks(tab) : null;
  run?.catch((e) => report(tab, e));
});

// ---------- messages from the popup, the page button, the picker and notices ----------

const answer = (reply, p) =>
  Promise.resolve(p).then(
    (r) => reply({ ok: true, ...r }),
    (e) => reply({ ok: false, error: e.message, code: e.code || '' })
  );

async function status() {
  const info = await ping(true);
  const p = await prefs();
  return {
    state: appState,
    connected: !!info,
    version: appInfo?.version || '',
    extVersion: VERSION,
    port: p.port,
    stats: info?.stats || null,
    skipSites: info?.capture?.captureSkipSites || [],
    siteRules: info?.capture?.siteRules || [],
    queues: info?.queues || [],
    releases: RELEASES,
  };
}

const handlers = {
  contentConfig: () => ping().then((info) => ({ mediaButton: info ? info.capture?.mediaButton !== false : true })),
  linkClick: (msg, sender) => {
    if (typeof msg.url !== 'string') return {};
    clicks.set(msg.url, { alt: !!msg.alt, shift: !!msg.shift, tabId: sender.tab?.id ?? -1, at: Date.now() });
    return {};
  },
  videoButton: async (msg, sender) => {
    if (!sender.tab) throw new Error('No tab');
    const pick = msg.item
      ? { kind: msg.item.kind, pageUrl: sender.tab.url, mediaUrl: msg.item.url, title: sender.tab.title }
      : await pickForTab(sender.tab, sender.url, msg.src);
    return sendMedia(pick);
  },
  tabMedia: async (_msg, sender) => {
    await restore();
    return { items: found.get(sender.tab?.id) || [], videoSite: isVideoSite(sender.tab?.url || '') };
  },
  mediaList: async (msg) => {
    await restore();
    const tab = await chrome.tabs.get(msg.tabId);
    return { items: found.get(msg.tabId) || [], videoSite: isVideoSite(tab.url), pageUrl: tab.url, title: tab.title };
  },
  sendMedia: async (msg) => {
    const tab = await chrome.tabs.get(msg.tabId);
    return sendMedia(msg.item ? { kind: msg.item.kind, pageUrl: tab.url, mediaUrl: msg.item.url, title: tab.title } : { kind: 'page', pageUrl: tab.url, title: tab.title });
  },
  status: () => status(),
  pairStart: () => pairStart(),
  pairConfirm: (msg) => pairConfirm(String(msg.requestId || ''), String(msg.code || '')),
  launch: async () => ({ connected: !!(await launchApp()), state: appState }),
  detectPort: async () => ({ port: await detectPort(), state: appState }),
  skipSite: (msg) =>
    post('/skip-site', { host: msg.host, skip: !!msg.skip }).then((res) => {
      if (appInfo?.capture && Array.isArray(res.captureSkipSites)) appInfo.capture.captureSkipSites = res.captureSkipSites;
      return res;
    }),
  siteRule: (msg) =>
    post('/site-rule', { host: msg.host, queueId: msg.queueId || '', quality: msg.quality || '', remove: !!msg.remove }).then((res) => {
      if (appInfo?.capture) appInfo.capture.siteRules = res.siteRules;
      return res;
    }),
  control: (msg) => post('/control', { id: msg.id, action: msg.action }).then((r) => (startPolling(), r)),
  pickLinks: async (msg) => {
    const tab = await chrome.tabs.get(msg.tabId);
    await pickLinks(tab, false);
    return {};
  },
  pickedLinks: async (msg, sender) => {
    const links = (Array.isArray(msg.links) ? msg.links : []).filter((l) => l && /^https?:/i.test(l.url)).slice(0, 10000);
    if (!links.length) throw new Error('No links picked');
    return sendLinks(sender.tab, links);
  },
  refreshLink: async (msg) => {
    if (!/^https?:/i.test(msg.page || '')) throw new Error('The page it came from is unknown');
    const tab = await chrome.tabs.create({ url: msg.page, active: true });
    await setRefreshWatch({ id: msg.id, tabId: tab.id, filename: msg.filename || '', until: Date.now() + 5 * 60 * 1000 });
    notice(tab.id, { text: 'Getting a fresh link', detail: `Start the download of “${msg.filename}” on this page again; Rea DM picks it up.`, kind: 'info', ms: 12000 });
    return {};
  },
  goToPage: async (msg) => {
    if (!/^https?:/i.test(msg.page || '')) throw new Error('The page it came from is unknown');
    const tabs = await chrome.tabs.query({});
    const open = tabs.find((t) => t.url === msg.page) || tabs.find((t) => t.url && hostOf(t.url) === hostOf(msg.page) && t.url.split('#')[0] === msg.page.split('#')[0]);
    if (open) {
      await chrome.tabs.update(open.id, { active: true });
      await chrome.windows.update(open.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: msg.page });
    }
    return {};
  },
  toastAction: async (msg) => {
    const op = await takeToastOp(String(msg.id), String(msg.key));
    if (!op) throw new Error('Too late for this button. Use the Rea DM popup instead.');
    await runToastOp(op);
    return {};
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  const handler = Object.hasOwn(handlers, msg?.type) ? handlers[msg.type] : null;
  if (!handler) return;
  if (msg.type === 'contentConfig') {
    handler(msg, sender).then(reply);
    return true;
  }
  answer(reply, Promise.resolve().then(() => handler(msg, sender)));
  return true;
});

drawToolbar();
ping(true);
