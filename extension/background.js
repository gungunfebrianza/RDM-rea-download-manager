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

// The codes the app puts next to every error (src/main/errors.js keeps the
// same list; a test checks they agree). Decisions use the code, never the text.
const ERR = Object.freeze({
  OFFLINE: 'offline',
  FORBIDDEN: 'forbidden',
  JSON_REQUIRED: 'json_required',
  NOT_FOUND: 'not_found',
  BAD_REQUEST: 'bad_request',
  NOT_PAIRED: 'not_paired',
  EXT_TOO_OLD: 'ext_too_old',
  PAIR_EXPIRED: 'pair_expired',
  PAIR_WRONG_CODE: 'pair_wrong_code',
  PAIR_TOO_MANY: 'pair_too_many',
  PAIR_DENIED: 'pair_denied',
  PAIR_CANCELLED: 'pair_cancelled',
});
// A pairing request with one of these is over: start a new one.
const PAIR_OVER = new Set([ERR.PAIR_EXPIRED, ERR.PAIR_TOO_MANY, ERR.PAIR_DENIED, ERR.PAIR_CANCELLED]);

let appInfo = null; // last /ping answer
// The connection, as one state machine every view draws from:
//   offline -> unpaired -> (pairing) -> ready, or appTooOld / extTooOld.
let appState = 'offline';
let appInfoAt = 0;
let pingInFlight = null;
let sseUnsupported = false;
let appActionUnsupported = false;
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
  return chrome.storage.local.get({
    enabled: true,
    port: DEFAULT_PORT,
    token: '',
    ask: false,
    autoLaunch: true,
    snoozeUntil: 0,
    badgeMode: 'auto',
    completeToast: false,
    incognitoAsk: true,
    videoBtnPos: 'top-right',
    videoBtnSkipSites: [],
    loginAllowSites: [],
    autoGentleMedia: false,
    autoGentleKB: 512,
  });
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
  constructor(message, code, data = {}) {
    super(message);
    this.code = code;
    this.data = data;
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
    noteError('Rea DM is not running');
    throw new AppError('Rea DM is not running', ERR.OFFLINE);
  }
  const data = await res.json().catch(() => ({}));
  lastContact = Date.now();
  // Older apps send no code: their status codes mean the same.
  const code = data.code || { 401: ERR.NOT_PAIRED, 426: ERR.EXT_TOO_OLD, 404: ERR.NOT_FOUND }[res.status] || ERR.BAD_REQUEST;
  if (code === ERR.NOT_PAIRED) {
    await chrome.storage.local.remove('token');
    setState('unpaired');
    throw new AppError('Pair the extension with Rea DM first', code);
  }
  if (code === ERR.EXT_TOO_OLD) {
    setState('extTooOld');
    throw new AppError('Update the Rea DM browser extension', code);
  }
  if (!res.ok) {
    noteError(data.error || `Rea DM answered ${res.status}`);
    throw new AppError(data.error || `Rea DM answered ${res.status}`, code, data);
  }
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
  if (state !== 'ready') {
    sseUnsupported = false;
    appActionUnsupported = false;
  }
  appState = state;
  drawToolbar();
  if (state === 'ready' && conn.pairing) updateConn({ pairing: null }); // paired another way meanwhile
  broadcast();
  if (popups.size) startPolling(); // keep the open popup current in the new state
}

// ---------- what every view draws ----------
// The worker owns the connection state; the popup (and any popup tab) only
// draws what it is sent, so two views never disagree and a closed popup loses
// nothing. pairing and notice live in session storage: a pairing survives the
// popup closing (it does as soon as the app window takes focus) and the worker
// restarting.

let conn = { pairing: null, notice: null }; // pairing: { requestId, check, expiresAt, triesLeft }; notice: { text, kind, at }
let lastContact = 0; // last answer from the app, of any kind
let lastError = null; // { text, at }: the last failure, for diagnostics
let connLoaded = null;
const NOTICE_MS = 2 * 60 * 1000;

function loadConn() {
  if (!chrome.storage?.session?.get) return Promise.resolve();
  connLoaded ||= chrome.storage.session.get('conn').then(
    (r) => {
      if (r?.conn) conn = { ...conn, ...r.conn };
      if (conn.pairing && conn.pairing.expiresAt <= Date.now()) conn.pairing = null;
    },
    ignore
  );
  return connLoaded;
}

function updateConn(patch) {
  conn = { ...conn, ...patch };
  chrome.storage.session.set({ conn }).catch(ignore); // best effort, like the other session state
  broadcast();
}

/** The one message every view shows (a popup shows the latest of this and its own). */
function notify(text, kind = 'error') {
  updateConn({ notice: text ? { text, kind, at: Date.now() } : null });
}

function noteError(text) {
  if (lastError?.text === text) return void (lastError.at = Date.now());
  lastError = { text, at: Date.now() };
}

/** a > b, for dotted versions. */
function newerVersion(a, b) {
  const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

function connView() {
  const notice = conn.notice && Date.now() - conn.notice.at < NOTICE_MS ? conn.notice : null;
  const bundled = appInfo?.bundledExtension || '';
  const capabilities = Array.isArray(appInfo?.capabilities) ? appInfo.capabilities : null;
  return {
    state: appState,
    pairing: appState === 'ready' ? null : conn.pairing,
    notice,
    extVersion: VERSION,
    version: appInfo?.version || '',
    bundledExtension: bundled,
    capabilities,
    legacyApp: appState === 'ready' && !capabilities,
    // The app ships a newer copy of this extension than the one running.
    update: newerVersion(bundled, VERSION) ? bundled : '',
    lastContact,
    lastError,
  };
}

function broadcast() {
  const view = connView();
  for (const port of popups) port.postMessage({ type: 'state', conn: view });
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
    if (Array.isArray(info?.capabilities)) {
      if (info.capabilities.includes('sse')) sseUnsupported = false;
      if (info.capabilities.includes('appAction')) appActionUnsupported = false;
    }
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

const NATIVE_HOST = 'dev.rea.downloadmanager';
let cachedCaptureConfig = null;

/** Start the app silently via Native Messaging when installed, falling back to rea-dm://open. */
let launching = null;
async function launchApp() {
  launching ||= (async () => {
    let tab = null;
    let launchedNatively = false;
    if (typeof chrome.runtime.sendNativeMessage === 'function') {
      launchedNatively = await new Promise((resolve) => {
        try {
          chrome.runtime.sendNativeMessage(NATIVE_HOST, { action: 'launch' }, () => {
            resolve(!chrome.runtime.lastError);
          });
        } catch {
          resolve(false);
        }
      });
    }
    if (!launchedNatively) {
      tab = await chrome.tabs.create({ url: 'rea-dm://open', active: true }).catch(() => null);
    }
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

// A request lives in conn.pairing until it ends: paired (by typing the code
// here or pressing Allow in the app), or over (expired, refused, too many
// wrong codes, cancelled). While it waits the worker asks the app how it is
// going, so Allow in the app finishes the pairing with no popup open.

async function pairStart() {
  await loadConn();
  await ping(true);
  if (appState === 'offline') {
    notify('Start Rea DM first: the app shows the pairing code.');
    throw new AppError('Start Rea DM first: the app shows the pairing code.', ERR.OFFLINE);
  }
  const old = conn.pairing;
  if (old) await post('/pair/cancel', { requestId: old.requestId }).catch(ignore); // replaced; the app closes its window
  const r = await post('/pair/request', { name: browserName() });
  updateConn({ pairing: { requestId: r.requestId, check: r.check || '', expiresAt: r.expiresAt, triesLeft: r.triesLeft ?? 5 }, notice: null });
  watchPairing();
  return {};
}

async function pairConfirm(code) {
  await loadConn();
  const p = conn.pairing;
  if (!p) {
    notify('The pairing request expired. Start again.');
    throw new AppError('The pairing request expired. Start again.', ERR.PAIR_EXPIRED);
  }
  try {
    const { token } = await post('/pair/confirm', { requestId: p.requestId, code });
    await paired(token);
    return { paired: true };
  } catch (e) {
    pairFailed(p, e);
    throw e;
  }
}

async function pairCancel() {
  await loadConn();
  const p = conn.pairing;
  updateConn({ pairing: null, notice: null });
  if (p) await post('/pair/cancel', { requestId: p.requestId }).catch(ignore); // the app may be gone; nothing to undo
  return {};
}

async function paired(token) {
  await chrome.storage.local.set({ token });
  updateConn({ pairing: null, notice: { text: 'Paired with Rea DM', kind: 'ok', at: Date.now() } });
  await ping(true);
}

function pairFailed(p, e) {
  if (conn.pairing?.requestId !== p.requestId) return; // a newer request took over
  // The tries left show under the code box; the message only says what happened.
  if (e.code === ERR.PAIR_WRONG_CODE) updateConn({ pairing: { ...p, triesLeft: e.data?.triesLeft ?? p.triesLeft - 1 }, notice: { text: 'Wrong code. Check the code in the Rea DM window.', kind: 'error', at: Date.now() } });
  else if (PAIR_OVER.has(e.code)) updateConn({ pairing: null, notice: { text: e.message, kind: 'error', at: Date.now() } });
  else notify(e.message); // offline for a moment: the request may still be good
}

let pairTimer = 0;
function watchPairing() {
  if (pairTimer) return;
  const tick = async () => {
    pairTimer = 0;
    await loadConn();
    const p = conn.pairing;
    if (!p) return;
    if (p.expiresAt <= Date.now()) return pairFailed(p, new AppError('The pairing request expired. Start again.', ERR.PAIR_EXPIRED));
    try {
      const r = await post('/pair/status', { requestId: p.requestId });
      if (r.state === 'paired' && r.token) return await paired(r.token);
      if (conn.pairing?.requestId === p.requestId && r.triesLeft != null && r.triesLeft !== p.triesLeft) updateConn({ pairing: { ...p, triesLeft: r.triesLeft } });
    } catch (e) {
      if (e.code === ERR.NOT_FOUND) return; // an app without Allow: typing the code is the only way
      if (e.code !== ERR.OFFLINE) pairFailed(p, e);
    }
    if (conn.pairing?.requestId === p.requestId) pairTimer = setTimeout(tick, 1500);
  };
  pairTimer = setTimeout(tick, 1000);
}

// ---------- logins and request facts the downloads need ----------

async function resolveCookieStoreId(tabOrIncognito) {
  if (tabOrIncognito && typeof tabOrIncognito === 'object' && tabOrIncognito.cookieStoreId) {
    return tabOrIncognito.cookieStoreId;
  }
  const wantIncognito = typeof tabOrIncognito === 'boolean' ? tabOrIncognito : !!tabOrIncognito?.incognito;
  if (!wantIncognito || typeof chrome.cookies?.getAllCookieStores !== 'function') return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    const tabId = typeof tabOrIncognito === 'object' ? tabOrIncognito?.id : -1;
    if (tabId >= 0) {
      const byTab = stores.find((s) => Array.isArray(s.tabIds) && s.tabIds.includes(tabId));
      if (byTab) return byTab.id;
    }
    const incog = stores.find((s) => s.id && s.id !== '0' && /incognito|private|1/i.test(s.id));
    return incog?.id;
  } catch {
    return undefined;
  }
}

async function getCookiesFor(url, tabOrIncognito = null) {
  try {
    const storeId = await resolveCookieStoreId(tabOrIncognito);
    const q = { url };
    if (storeId) q.storeId = storeId;
    const list = await chrome.cookies.getAll(q);
    const out = Array.isArray(list) ? list : [];
    return out;
  } catch {
    return [];
  }
}

async function cookieHeader(url, tabOrIncognito = null) {
  const list = await getCookiesFor(url, tabOrIncognito);
  return list.map((c) => `${c.name}=${c.value}`).join('; ');
}

// The login header a site's own pages sent (Bearer or Basic), per host, kept in
// memory only and handed over only for downloads from that same host. Off
// unless the person turns on "Pass site sign-ins" in the popup: until then the
// webRequest listener is not even registered, saving service-worker wakeups.
const AUTH_TTL_MS = 30 * 60 * 1000;
const authByHost = new Map(); // host -> { value, at }
let useLogins = false;
let loginAllowSites = [];
let authListenerOn = false;

function syncAuthListener(enable) {
  const api = chrome.webRequest?.onBeforeSendHeaders;
  if (!api) return;
  if (enable && !authListenerOn) {
    const authFilter = { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other'] };
    try {
      // "extraHeaders" is Chrome only; Firefox shows every header without it.
      api.addListener(rememberAuth, authFilter, ['requestHeaders', 'extraHeaders']);
    } catch {
      api.addListener(rememberAuth, authFilter, ['requestHeaders']);
    }
    authListenerOn = true;
  } else if (!enable && authListenerOn) {
    api.removeListener?.(rememberAuth);
    authListenerOn = false;
  }
}

let cachedEnabled = true;
let cachedSnoozeUntil = 0;
let cachedBadgeMode = 'auto';
let cachedAutoGentle = false;
let cachedAutoGentleKB = 512;

chrome.storage.local
  .get({ useLogins: false, loginAllowSites: [], enabled: true, snoozeUntil: 0, badgeMode: 'auto', autoGentleMedia: false, autoGentleKB: 512 })
  .then(
    (p) => {
      useLogins = !!p.useLogins;
      loginAllowSites = Array.isArray(p.loginAllowSites) ? p.loginAllowSites : [];
      cachedEnabled = p.enabled !== false;
      cachedSnoozeUntil = Number(p.snoozeUntil) || 0;
      cachedBadgeMode = p.badgeMode || 'auto';
      cachedAutoGentle = !!p.autoGentleMedia;
      cachedAutoGentleKB = Math.max(64, Math.min(102400, Number(p.autoGentleKB) || 512));
      syncAuthListener(useLogins);
      drawToolbar();
    },
    ignore
  ); // stays off if storage fails

function broadcastContentConfig(patch) {
  chrome.tabs
    .query({ url: ['http://*/*', 'https://*/*'] })
    .then((tabs) => {
      for (const t of tabs || []) {
        chrome.tabs.sendMessage(t.id, { type: 'configUpdate', ...patch }).catch(ignore); // tab without content script
      }
    })
    .catch(ignore); // tabs API unavailable
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.useLogins) {
    useLogins = !!changes.useLogins.newValue;
    syncAuthListener(useLogins);
    if (!useLogins) authByHost.clear();
  }
  if (changes.loginAllowSites) {
    loginAllowSites = Array.isArray(changes.loginAllowSites.newValue) ? changes.loginAllowSites.newValue : [];
    if (loginAllowSites.length) {
      for (const h of [...authByHost.keys()]) {
        if (!loginAllowSites.some((pat) => wildcard(pat, h))) authByHost.delete(h);
      }
    }
  }
  if (changes.enabled) cachedEnabled = changes.enabled.newValue !== false;
  if (changes.snoozeUntil) cachedSnoozeUntil = Number(changes.snoozeUntil.newValue) || 0;
  if (changes.badgeMode) cachedBadgeMode = changes.badgeMode.newValue || 'auto';
  if (changes.autoGentleMedia) {
    cachedAutoGentle = !!changes.autoGentleMedia.newValue;
    evaluateAutoGentle().catch(ignore); // best-effort auto-gentle sync
  }
  if (changes.autoGentleKB) {
    cachedAutoGentleKB = Math.max(64, Math.min(102400, Number(changes.autoGentleKB.newValue) || 512));
  }
  if (changes.videoBtnPos || changes.videoBtnSkipSites) {
    prefs()
      .then((p) => broadcastContentConfig({ videoBtnPos: p.videoBtnPos, videoBtnSkipSites: p.videoBtnSkipSites }))
      .catch(ignore); // best-effort live content script update
  }
  if (changes.snoozeUntil || changes.badgeMode || changes.enabled) drawToolbar();
});

function rememberAuth(details) {
  if (!useLogins) return;
  const h = details.requestHeaders?.find((x) => x.name.toLowerCase() === 'authorization');
  if (!h || !/^(Bearer|Basic) /.test(h.value)) return;
  const host = hostOf(details.url);
  if (!host) return;
  if (loginAllowSites.length && !loginAllowSites.some((pat) => wildcard(pat, host))) return;
  authByHost.delete(host);
  authByHost.set(host, { value: h.value, at: Date.now() });
  while (authByHost.size > 50) authByHost.delete(authByHost.keys().next().value);
}
function authFor(url) {
  if (!useLogins) return undefined;
  const host = hostOf(url);
  if (loginAllowSites.length && !loginAllowSites.some((pat) => wildcard(pat, host))) return undefined;
  const a = authByHost.get(host);
  return a && Date.now() - a.at < AUTH_TTL_MS ? a.value : undefined;
}

// Form posts that turn into downloads: the app cannot repeat a POST, so they stay in the browser.
// However, a POST that 302/303-redirects to a GET file URL IS safe to capture on the redirect target.
const posted = new Map(); // url -> at
function rememberPost(details) {
  if (details.method !== 'POST') return;
  const now = Date.now();
  posted.set(details.url, now);
  for (const [u, at] of posted) if (now - at > 60000) posted.delete(u);
  while (posted.size > 200) posted.delete(posted.keys().next().value);
}
function clearPostRedirect(details) {
  if ((details.statusCode === 302 || details.statusCode === 303) && posted.has(details.url)) {
    posted.delete(details.url);
    if (details.redirectUrl) posted.delete(details.redirectUrl);
  }
}

const filter = { urls: ['http://*/*', 'https://*/*'] };
chrome.webRequest.onBeforeRequest.addListener(rememberPost, { ...filter, types: ['main_frame', 'sub_frame'] });
chrome.webRequest.onBeforeRedirect?.addListener(clearPostRedirect, { ...filter, types: ['main_frame', 'sub_frame'] });

// ---------- modifier clicks from pages (Alt: keep in browser, Shift: choose first) ----------

// Memory only, on purpose: the click message and the download it starts arrive
// within milliseconds, each event keeps the worker awake, and a record is
// useless after 10 seconds anyway.
const clicks = new Map(); // url -> { alt, shift, tabId, at }
function takeClick(urls, { consume = true } = {}) {
  const list = Array.isArray(urls) ? urls : [urls];
  const now = Date.now();
  for (const [u, c] of clicks) if (now - c.at > 10000) clicks.delete(u);
  for (const u of list) {
    const c = u && clicks.get(u);
    if (c) {
      if (consume) clicks.delete(u);
      return c;
    }
  }
  return null;
}

const TOAST_KEEP_MS = 30000; // a button keeps working this long after its notice closes
let toastOpChain = Promise.resolve();
function withToastLock(fn) {
  const next = toastOpChain.catch(ignore).then(fn); // keep lock chain moving after prior failure
  toastOpChain = next;
  return next;
}

function saveToastOps(id, ops, until) {
  return withToastLock(async () => {
    const { toasts = {} } = await chrome.storage.session.get('toasts');
    const now = Date.now();
    for (const [k, t] of Object.entries(toasts)) if (t.until < now) delete toasts[k];
    toasts[id] = { until, ops };
    await chrome.storage.session.set({ toasts });
  });
}

function takeToastOp(id, key) {
  return withToastLock(async () => {
    const { toasts = {} } = await chrome.storage.session.get('toasts');
    const t = toasts[id];
    if (!t || t.until < Date.now() || !t.ops[key]) return null;
    delete toasts[id];
    await chrome.storage.session.set({ toasts });
    return t.ops[key];
  });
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
    case 'popup':
      return openPopup();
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
  const [tab] = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])) || [];
  return tab || null;
}

const toastReadyTabs = new Set();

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
  const injectAndShow = async () => {
    if (!toastReadyTabs.has(tab.id)) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['toast.js'] });
      toastReadyTabs.add(tab.id);
    }
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      args: [{ id, text, detail, kind, ms, actions: actions.map((a, i) => ({ key: String(i), label: a.label })) }],
      func: (opts) => {
        if (!window.__reaDmToast) return false;
        window.__reaDmToast(opts);
        return true;
      },
    });
    if (res && res[0]?.result === false) {
      toastReadyTabs.delete(tab.id);
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['toast.js'] });
      toastReadyTabs.add(tab.id);
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        args: [{ id, text, detail, kind, ms, actions: actions.map((a, i) => ({ key: String(i), label: a.label })) }],
        func: (opts) => window.__reaDmToast?.(opts),
      });
    }
    return true;
  };
  const shown =
    tab?.id >= 0 &&
    /^https?:/.test(tab.url || '') &&
    (await injectAndShow().catch(() => {
      toastReadyTabs.delete(tab.id);
      return false;
    }));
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

const WILDCARD_CACHE = new Map();
function wildcard(pattern, host) {
  const key = String(pattern || '');
  let re = WILDCARD_CACHE.get(key);
  if (!re) {
    if (WILDCARD_CACHE.size >= 256) WILDCARD_CACHE.delete(WILDCARD_CACHE.keys().next().value);
    re = new RegExp('^' + key.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    WILDCARD_CACHE.set(key, re);
  }
  return re.test(host);
}

const MIME_TO_EXT = {
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/x-7z-compressed': '7z',
  'application/vnd.rar': 'rar',
  'application/x-rar-compressed': 'rar',
  'application/gzip': 'gz',
  'application/x-gzip': 'gz',
  'application/x-tar': 'tar',
  'application/x-bzip2': 'bz2',
  'application/x-xz': 'xz',
  'application/zstd': 'zst',
  'application/pdf': 'pdf',
  'application/x-msdownload': 'exe',
  'application/vnd.microsoft.portable-executable': 'exe',
  'application/x-msi': 'msi',
  'application/vnd.android.package-archive': 'apk',
  'application/x-apple-diskimage': 'dmg',
  'application/vnd.debian.binary-package': 'deb',
  'application/x-iso9660-image': 'iso',
  'video/mp4': 'mp4',
  'video/x-matroska': 'mkv',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
};

function extOfItem(item) {
  const fromName = extOf(nameFrom(item));
  if (fromName) return fromName;
  const mime = String(item.mime || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[mime] || '';
}

function siteExtsFor(cfg, ...urls) {
  const rules = Array.isArray(cfg.siteRules) ? cfg.siteRules : [];
  if (!rules.length) return [];
  const exts = [];
  for (const u of urls) {
    const host = hostOf(u);
    if (!host) continue;
    for (const r of rules) {
      if (r && typeof r.site === 'string' && Array.isArray(r.captureExts) && r.captureExts.length && wildcard(r.site, host)) {
        exts.push(...r.captureExts);
      }
    }
  }
  return exts;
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
  const ext = extOfItem(item);
  const siteExts = siteExtsFor(cfg, item.referrer, url);
  const wanted = !!ext && ((cfg.captureExts || []).includes(ext) || siteExts.includes(ext));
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

// Per-tab temporary capture pause (in session storage so it survives worker suspension).
const pausedTabs = new Set();
let pausedLoaded = null;
function loadPausedTabs() {
  if (!chrome.storage?.session?.get) return Promise.resolve();
  pausedLoaded ||= chrome.storage.session
    .get('pausedTabs')
    .then((r) => {
      for (const id of r?.pausedTabs || []) pausedTabs.add(+id);
    })
    .catch(ignore); // best-effort restore of tab-level pauses
  return pausedLoaded;
}
function savePausedTabs() {
  return chrome.storage.session.set({ pausedTabs: [...pausedTabs] }).catch(ignore); // best-effort persistence
}

const handledDownloads = new Set();
const inFlightDownloads = new Map(); // id -> Promise<boolean>
function markHandledDownload(id) {
  handledDownloads.add(id);
  while (handledDownloads.size > 300) handledDownloads.delete(handledDownloads.values().next().value);
}

function browserClientHints() {
  const hints = {};
  if (navigator.language) hints['accept-language'] = navigator.language;
  const plat = /Windows/i.test(navigator.userAgent) ? '"Windows"' : /Mac OS/i.test(navigator.userAgent) ? '"macOS"' : /Linux/i.test(navigator.userAgent) ? '"Linux"' : '';
  if (plat) hints['sec-ch-ua-platform'] = plat;
  const uaData = navigator.userAgentData;
  if (uaData?.brands?.length) {
    hints['sec-ch-ua'] = uaData.brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
    hints['sec-ch-ua-mobile'] = uaData.mobile ? '?1' : '?0';
  }
  hints['sec-fetch-site'] = 'same-origin';
  hints['sec-fetch-dest'] = 'document';
  hints['sec-fetch-mode'] = 'navigate';
  return hints;
}

// A failed link waiting for a fresh copy from its page: { id, tabId, filename, until, items? }.
// In session storage: the person may take minutes to find the button again, and
// the worker would be stopped and restarted meanwhile.
const getRefreshWatch = () => chrome.storage.session.get('refreshWatch').then((r) => r.refreshWatch || null, () => null);
const setRefreshWatch = (w) => (w ? chrome.storage.session.set({ refreshWatch: w }) : chrome.storage.session.remove('refreshWatch')).catch(ignore); // best effort, like the other session state

async function interceptDownload(item, { fromDetermining = false } = {}) {
  if (handledDownloads.has(item.id)) return false;
  const prev = inFlightDownloads.get(item.id);
  if (prev) {
    if (!fromDetermining) return false;
    // Wait for onCreated to finish; if it skipped because Content-Disposition had not arrived yet,
    // re-evaluate now with the resolved filename before calling suggest().
    await prev.catch(ignore); // error already handled by the first pass
    if (handledDownloads.has(item.id) || inFlightDownloads.has(item.id)) return false;
  }
  const run = interceptDownloadInner(item, { fromDetermining }).finally(() => {
    if (inFlightDownloads.get(item.id) === run) inFlightDownloads.delete(item.id);
  });
  inFlightDownloads.set(item.id, run);
  return run;
}

async function interceptDownloadInner(item, { fromDetermining = false } = {}) {
  const p = await prefs();
  if (!p.enabled) return false;
  if (p.snoozeUntil && p.snoozeUntil > Date.now()) return false;
  await loadPausedTabs();
  const url = item.finalUrl || item.url;
  // Peek on onCreated so onDeterminingFilename retains Shift/checksum/tabId if onCreated skips.
  const click = takeClick([item.url, item.finalUrl], { consume: false });
  if (click?.alt) {
    takeClick([item.url, item.finalUrl], { consume: true });
    markHandledDownload(item.id);
    return false; // Alt+click: this one stays in the browser
  }
  const activeTab = click?.tabId >= 0 ? { id: click.tabId } : await targetTab(-1);
  if (activeTab?.id >= 0 && pausedTabs.has(activeTab.id)) return false;

  let info = await ping();
  if (info?.capture) {
    cachedCaptureConfig = info.capture;
    chrome.storage.local.set({ lastCaptureConfig: info.capture }).catch(ignore); // cache for offline auto-launch gating
  }
  if (!info && appState === 'offline' && p.autoLaunch && /^https?:/i.test(url)) {
    const capCfg = cachedCaptureConfig || (await chrome.storage.local.get('lastCaptureConfig').then((r) => r.lastCaptureConfig, () => null));
    const shouldLaunch = capCfg ? decide(item, capCfg).capture : !!extOfItem(item);
    if (shouldLaunch) {
      info = await launchApp();
    }
  }
  if (!info) return false;

  const watch = await getRefreshWatch();
  if (watch && Date.now() < watch.until && /^https?:/i.test(url)) {
    const fname = nameFrom(item);
    const list = Array.isArray(watch.items) ? watch.items : [{ id: watch.id, filename: watch.filename }];
    const hit = list.find((x) => (x.filename && fname === x.filename) || (list.length === 1 && click?.tabId === watch.tabId));
    if (hit) {
      takeClick([item.url, item.finalUrl], { consume: true });
      markHandledDownload(item.id);
      const rest = list.filter((x) => x.id !== hit.id);
      await setRefreshWatch(rest.length ? { ...watch, items: rest } : null);
      await chrome.downloads.cancel(item.id).catch(ignore); // browser copy cancelled after refresh handoff
      await chrome.downloads.erase({ id: item.id }).catch(ignore); // browser copy erased after refresh handoff
      try {
        await post('/refresh', { id: hit.id, url, referer: item.referrer || '', cookies: await cookieHeader(url, !!item.incognito), userAgent: navigator.userAgent, authorization: authFor(url) });
        notice(watch.tabId, { text: 'Fresh link sent to Rea DM', detail: rest.length ? `${rest.length} more left on this page.` : 'The download continues where it stopped.' });
        startPolling();
      } catch (e) {
        notice(watch.tabId, { text: 'Could not refresh the link', detail: e.message, kind: 'error' });
      }
      return true;
    }
  }

  const verdict = decide(item, info.capture || {});
  if (!verdict.capture) {
    if (verdict.note && !fromDetermining) notice(click?.tabId, { text: 'Kept in the browser', detail: `${nameFrom(item) || 'This file'}: ${verdict.note}.`, kind: 'info' });
    return false;
  }

  takeClick([item.url, item.finalUrl], { consume: true });
  markHandledDownload(item.id);
  await chrome.downloads.cancel(item.id).catch(ignore); // already finished or removed by the browser
  await chrome.downloads.erase({ id: item.id }).catch(ignore); // already finished or removed by the browser
  const isIncognito = !!item.incognito;
  const body = {
    url,
    referer: isIncognito ? '' : item.referrer || '',
    pageUrl: isIncognito ? '' : item.referrer || '',
    cookies: await cookieHeader(url, isIncognito),
    userAgent: navigator.userAgent,
    extraHeaders: browserClientHints(),
    authorization: authFor(url),
    filename: nameFrom(item) || undefined,
    size: item.totalBytes > 0 ? item.totalBytes : undefined,
    mime: item.mime || '',
    ...(click?.checksum ? { expectedChecksum: click.checksum } : {}),
    ask: !!(click?.shift || p.ask || (isIncognito && p.incognitoAsk)) || undefined,
  };
  let res;
  try {
    res = await post('/add', body);
  } catch (e) {
    // The app went away between ping and hand-off: give the download back to the browser.
    downloadInBrowser(url);
    notice(click?.tabId, { text: 'Kept in the browser', detail: e.message, kind: 'error' });
    return false;
  }
  afterAdd(res, body, click?.tabId);
  return true;
}

chrome.downloads.onCreated.addListener((item) => {
  interceptDownload(item, { fromDetermining: false }).catch(ignore); // download errors reported via notice()
});

// Catch dynamic/redirected URLs whose filename arrives only via Content-Disposition.
chrome.downloads.onDeterminingFilename?.addListener((item, suggest) => {
  if (handledDownloads.has(item.id)) {
    suggest();
    return;
  }
  interceptDownload(item, { fromDetermining: true })
    .catch(() => false)
    .finally(() => {
      try {
        suggest();
      } catch {} // Chrome ignores suggest() if the download was already cancelled
    });
  return true;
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
const seenActive = new Set(); // active download ids watched for optional completion toasts

function setStats(stats) {
  snapshot.stats = stats;
  drawToolbar();
}

function speedText(bps) {
  if (!bps || bps < 1) return '';
  const u = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let n = bps;
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}

// The app holds /downloads open until its list changes (long polling), so an
// update shows at once and an idle popup costs a request every 20 seconds.
const WAIT_MS = 20000;
const MIN_GAP_MS = 500; // at most two requests a second while files download
const PING_MS = 2000; // how often an open popup checks an unpaired app is still there

const MEETING_HOSTS = /(^|\.)(meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|discord\.com|app\.slack\.com|webex\.com)$/i;
let autoGentleActive = false;

async function evaluateAutoGentle() {
  if (appActionUnsupported) return false;
  if (!cachedAutoGentle) {
    if (autoGentleActive && appState === 'ready') {
      autoGentleActive = false;
      await post('/app', { action: 'throttle', limitKB: 0, durationMin: 0 }).catch((e) => {
        if (e?.code === ERR.NOT_FOUND) appActionUnsupported = true;
      });
    }
    return false;
  }
  if (appState !== 'ready') return false;
  const tabs = (await chrome.tabs.query({}).catch(() => [])) || [];
  const busyTab = tabs.some((t) => t.audible || (t.url && MEETING_HOSTS.test(hostOf(t.url))));
  const hasActiveDl = (snapshot.stats?.active || 0) > 0;
  if (busyTab && hasActiveDl) {
    const curEff = snapshot.throttle?.effectiveLimitKB || 0;
    if (!autoGentleActive && (!curEff || curEff > cachedAutoGentleKB)) {
      autoGentleActive = true;
      await post('/app', { action: 'throttle', limitKB: cachedAutoGentleKB, durationMin: 60 }).catch((e) => {
        autoGentleActive = false;
        if (e?.code === ERR.NOT_FOUND) appActionUnsupported = true;
      });
    }
    return true;
  }
  if (autoGentleActive && (!busyTab || !hasActiveDl)) {
    autoGentleActive = false;
    await post('/app', { action: 'throttle', limitKB: 0, durationMin: 0 }).catch((e) => {
      if (e?.code === ERR.NOT_FOUND) appActionUnsupported = true;
    });
  }
  return false;
}

let lastSamplesSaveAt = 0;
let lastAutoGentleAt = 0;

function applyDownloadsSnapshot(nextSnap) {
  snapshot = nextSnap;
  samples.push(snapshot.stats?.speed || 0);
  if (samples.length > SPEED_SAMPLES) samples = samples.slice(-SPEED_SAMPLES);
  setState('ready');
  const finished = [];
  const presentIds = new Set();
  for (const d of snapshot.items || []) {
    presentIds.add(d.id);
    if (d.status === 'completed' && seenActive.has(d.id)) {
      seenActive.delete(d.id);
      finished.push(d);
    } else if (d.status === 'downloading' || d.status === 'connecting') {
      seenActive.add(d.id);
    } else if (d.status === 'error' || d.status === 'paused') {
      seenActive.delete(d.id);
    }
  }
  // Prune IDs deleted from the desktop app while active.
  for (const id of [...seenActive]) {
    if (!presentIds.has(id)) seenActive.delete(id);
  }
  if (finished.length) {
    prefs()
      .then((p) => {
        if (!p.completeToast) return;
        for (const d of finished.slice(0, 3)) {
          notice(-1, {
            text: 'Download complete',
            detail: d.filename,
            ms: 7000,
            actions: [
              { label: 'Open', op: ['control', { id: d.id, action: 'open' }] },
              { label: 'Folder', op: ['control', { id: d.id, action: 'folder' }] },
            ],
          });
        }
      })
      .catch(ignore); // best-effort completion notice
  }
  drawToolbar();
  for (const port of popups) port.postMessage({ type: 'downloads', snapshot, samples, state: appState });
  const now = Date.now();
  if (now - lastSamplesSaveAt >= 2000) {
    lastSamplesSaveAt = now;
    chrome.storage.session.set({ samples }).catch(ignore); // the sparkline survives a worker restart
  }
  if (now - lastAutoGentleAt >= 2000) {
    lastAutoGentleAt = now;
    evaluateAutoGentle().catch(ignore); // best-effort call/video throttle check
  }
}

async function handleSseEvent(event, data) {
  if (event === 'downloads' && data) {
    applyDownloadsSnapshot(data);
  } else if (event === 'throttle' && data) {
    snapshot = { ...snapshot, throttle: data };
    for (const port of popups) port.postMessage({ type: 'downloads', snapshot, samples, state: appState });
  } else if (event === 'profiles' && data) {
    if (appInfo?.capture) {
      const rules = (data.profiles || []).filter((p) => p.queueId || p.quality || p.maxConnections || p.maxConcurrent || p.captureExts?.length || p.saveDir);
      appInfo.capture.siteRules = rules;
      appInfo.capture.captureSkipSites = (data.profiles || []).filter((p) => p.skipCapture).map((p) => p.site);
    }
    for (const port of popups) port.postMessage({ type: 'profiles', data });
  } else if (event === 'browser-fallback' && data?.url) {
    await downloadInBrowser(data.url);
    notice(-1, { text: `Downloading in ${browserName()}`, detail: data.filename || hostOf(data.url), kind: 'info' });
  } else if (event === 'refresh-batch' && data?.sourcePage && Array.isArray(data.items) && data.items.length) {
    const tab = await chrome.tabs.create({ url: data.sourcePage, active: true }).catch(() => null);
    if (tab) {
      await setRefreshWatch({ id: data.items[0].id, tabId: tab.id, filename: data.items[0].filename || '', items: data.items, until: Date.now() + 10 * 60 * 1000 });
      notice(tab.id, {
        text: `Refreshing ${data.items.length} expired download${data.items.length === 1 ? '' : 's'}`,
        detail: 'Click each download on this page again; Rea DM resumes them automatically.',
        kind: 'info',
        ms: 14000,
      });
    }
  }
}

let sseAbort = null;
let sseFailures = 0;
async function startSse() {
  if (sseAbort || sseUnsupported || typeof fetch !== 'function' || typeof TextDecoder === 'undefined') return false;
  if (Array.isArray(appInfo?.capabilities) && !appInfo.capabilities.includes('sse')) return false;
  const p = await prefs();
  if (!p.token) return false;
  const ac = new AbortController();
  sseAbort = ac;
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}/events`, {
      headers: { Authorization: `Bearer ${p.token}`, 'X-Rea-Extension': `${VERSION}; protocol=${EXT_PROTOCOL}` },
      signal: ac.signal,
    });
    if (res.status === 404) sseUnsupported = true;
    if (res.status === 401) setState('unpaired');
    if (res.status === 426) setState('appTooOld');
    if (!res.ok || !res.body?.getReader) {
      sseAbort = null;
      sseFailures++;
      return false;
    }
    sseFailures = 0;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let curEvent = 'message';
    (async () => {
      let sawData = false;
      try {
        while (!ac.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          sawData = true;
          sseFailures = 0;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            curEvent = 'message';
            const dataLines = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith('event:')) curEvent = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (!dataLines.length) continue;
            try {
              await handleSseEvent(curEvent, JSON.parse(dataLines.join('\n')));
            } catch {} // malformed SSE frame ignored
          }
        }
      } catch {
        sseFailures++;
        if (sseFailures >= 2) setState('offline');
      } finally {
        reader.cancel?.().catch(ignore); // close server-side SSE socket promptly
        ac.abort();
        if (sseAbort === ac) sseAbort = null;
        if (!sawData) sseFailures++;
        if (popups.size || snapshot.stats?.active > 0) {
          startPolling(Math.min(15000, 1000 * 2 ** Math.min(sseFailures, 4)));
        }
      }
    })();
    return true;
  } catch {
    if (sseAbort === ac) sseAbort = null;
    sseFailures++;
    if (sseFailures >= 2) setState('offline');
    return false;
  }
}

async function pollOnce(wait = 0) {
  try {
    const since = wait && snapshot.rev ? `?since=${snapshot.rev}&wait=${wait}` : '';
    const nextSnap = await call('GET', `/downloads${since}`, undefined, { timeout: wait + 3000 });
    applyDownloadsSnapshot(nextSnap);
    return snapshot;
  } catch (e) {
    if (e.code === 'offline') setState('offline');
    snapshot = { stats: { active: 0, speed: 0, progress: null }, items: snapshot.items }; // no rev: ask afresh next time
  }
  drawToolbar();
  for (const port of popups) port.postMessage({ type: 'downloads', snapshot, samples, state: appState });
  chrome.storage.session.set({ samples }).catch(ignore); // the sparkline survives a worker restart
  return snapshot;
}

/** Poll while something downloads or a popup is open; uses live SSE when available and falls back to long polling. */
function startPolling(initialDelayMs = 300) {
  if (sseAbort || pollTimer) return;
  const loop = async () => {
    pollTimer = 0;
    if (appState === 'ready' && (await startSse())) return;
    let delay = PING_MS;
    let keep = popups.size > 0;
    if (appState === 'ready' || appState === 'offline') {
      // Offline keeps going while a popup is open: the app may be starting.
      const started = Date.now();
      const snap = await pollOnce(snapshot.rev ? WAIT_MS : 0);
      // An app without long polling (no rev) answers at once: pace those requests.
      delay = snap.rev ? Math.max(0, MIN_GAP_MS - (Date.now() - started)) : POLL_MS;
      keep ||= snap.stats.active > 0;
    } else {
      // Unpaired or a version mismatch: /downloads would only collect refusals.
      // A ping still shows an open popup the app closing, or being updated.
      await ping(true);
    }
    if (keep && !pollTimer && !sseAbort) pollTimer = setTimeout(loop, delay);
  };
  pollTimer = setTimeout(loop, initialDelayMs);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'popup' || port.sender?.id !== chrome.runtime.id) return;
  popups.add(port);
  port.onDisconnect.addListener(() => popups.delete(port));
  loadConn().then(() => {
    port.postMessage({ type: 'state', conn: connView() });
    if (conn.pairing) watchPairing();
  });
  chrome.storage.session
    .get('samples')
    .then(({ samples: saved }) => {
      if (!samples.length && Array.isArray(saved)) samples = saved;
    })
    .catch(ignore)
    .finally(() => port.postMessage({ type: 'downloads', snapshot, samples, state: appState }));
  startPolling();
});

async function setSnooze(minutes) {
  const mins = Math.max(0, Math.min(1440, Math.floor(Number(minutes) || 0)));
  const until = mins > 0 ? Date.now() + mins * 60000 : 0;
  cachedSnoozeUntil = until;
  await chrome.storage.local.set({ snoozeUntil: until });
  await Promise.resolve(chrome.alarms?.clear?.('rea-dm-snooze-end')).catch(ignore); // clear any prior snooze alarm
  if (mins > 0) chrome.alarms?.create?.('rea-dm-snooze-end', { delayInMinutes: mins });
  drawToolbar();
  return { snoozeUntil: until };
}

// Wake now and then to keep the toolbar icon honest about the app.
chrome.alarms?.create('rea-dm-tick', { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener(async (a) => {
  if (a.name === 'rea-dm-snooze-end') {
    cachedSnoozeUntil = 0;
    await chrome.storage.local.set({ snoozeUntil: 0 }).catch(ignore); // best-effort snooze clear
    drawToolbar();
    return;
  }
  if (a.name !== 'rea-dm-tick') return;
  if (cachedSnoozeUntil && cachedSnoozeUntil <= Date.now()) {
    cachedSnoozeUntil = 0;
    await chrome.storage.local.set({ snoozeUntil: 0 }).catch(ignore); // expire snooze on periodic tick
  }
  const info = await ping(true);
  if (info?.stats?.active > 0) startPolling();
});
chrome.runtime.onStartup.addListener(() => ping(true));

// ---------- toolbar icon ----------

const COLORS = { ready: '#2f80ed', offline: '#7d8597', unpaired: '#d99a00', appTooOld: '#d99a00', extTooOld: '#d99a00' };

/** The Rea DM mark, tinted by state, with a progress ring while downloading. */
function iconImage(size, state, progress) {
  const c = new OffscreenCanvas(size, size);
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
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

function globalTitle() {
  const { active = 0, speed = 0 } = snapshot.stats || {};
  const snoozed = !cachedEnabled || cachedSnoozeUntil > Date.now();
  const readyBase = active > 0 ? `Rea DM: ${active} downloading${speed > 0 ? ` (${speedText(speed)})` : ''}` : 'Rea DM: connected';
  const readyText = snoozed ? `${readyBase} · ${cachedEnabled ? 'capture snoozed' : 'capture paused'}` : readyBase;
  const title = {
    ready: readyText,
    offline: 'Rea DM is not running',
    unpaired: 'Rea DM: pair the extension with the app',
    appTooOld: 'Rea DM: update the app',
    extTooOld: 'Rea DM: update the extension',
  };
  return title[appState] || 'Rea Download Manager';
}

let lastIcon = '';
let lastGlobalBadge = '';
const lastTabBadge = new Map();
function drawToolbar() {
  const { active = 0, progress = null } = snapshot.stats || {};
  const snoozed = !cachedEnabled || cachedSnoozeUntil > Date.now();
  const ring = appState === 'ready' && active > 0 ? progress ?? 0 : null;
  const key = `${appState}:${ring == null ? '-' : Math.round(ring * 40)}`;
  if (key !== lastIcon && typeof OffscreenCanvas !== 'undefined') {
    lastIcon = key;
    try {
      const i16 = iconImage(16, appState, ring);
      const i32 = iconImage(32, appState, ring);
      if (i16 && i32) chrome.action.setIcon({ imageData: { 16: i16, 32: i32 } }).catch(ignore);
    } catch {} // a browser without OffscreenCanvas 2D keeps the packaged icon
  }
  const showDl = cachedBadgeMode !== 'streams' && active > 0;
  const text = appState === 'offline' ? 'off' : appState !== 'ready' ? '!' : snoozed && !showDl ? 'zz' : showDl ? String(active) : '';
  const color = appState === 'ready' ? (showDl ? '#1f9d55' : '#7d8597') : appState === 'offline' ? '#7d8597' : '#d99a00';
  const title = globalTitle();
  const badgeKey = `${text}\0${color}\0${title}`;
  if (badgeKey !== lastGlobalBadge) {
    lastGlobalBadge = badgeKey;
    chrome.action.setBadgeBackgroundColor({ color }).catch(ignore);
    chrome.action.setBadgeText({ text }).catch(ignore);
    chrome.action.setTitle({ title }).catch(ignore);
  }
  for (const tabId of found.keys()) badge(tabId);
}

// ---------- video and stream detection ----------

// Pages where the video comes from a site extractor (yt-dlp) rather than a URL
// we can see in the network: their players stream in small encrypted-URL chunks.
const VIDEO_SITES = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|reddit\.com|bilibili\.com|soundcloud\.com)$/i;
const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|flv|avi|wmv|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const SUB_EXT = /\.(vtt|srt)$/i;
const FRAGMENT = /\.(ts|m4s|m4f|cmfv|cmfa)$|[/_.-](seg|segment|frag|fragment|chunk)[-_]?\d+/i;
const MIN_MEDIA_BYTES = 512 * 1024;
const PER_TAB = 30;
const MANIFEST_MAX_BYTES = 256 * 1024;

const found = new Map(); // tabId -> [{ url, kind, mime, size, at, variants?, drm?, frameId?, initiator? }]
const loadedTabs = new Set();
const restoreInflight = new Map(); // tabId -> Promise<Array>
const TAB_KEY = (tabId) => `found:${tabId}`;

function isVideoSite(url) {
  try {
    return VIDEO_SITES.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function isPlaylistUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(h)) {
      return /^\/playlist\b/i.test(u.pathname) || (u.searchParams.has('list') && !u.searchParams.has('v'));
    }
    if (/(^|\.)soundcloud\.com$/.test(h)) return /\/sets\//i.test(u.pathname);
    if (/(^|\.)vimeo\.com$/.test(h)) return /\/(album|showcase)\//i.test(u.pathname);
    if (/(^|\.)bilibili\.com$/.test(h)) return /\/(medialist|collectiondetail)/i.test(u.pathname);
    return false;
  } catch {
    return false;
  }
}

// Per-tab session storage avoids rewriting every tab's media map on each sniffed stream.
// Deduplicates concurrent calls on a cold SW so parallel onHeadersReceived events never clobber each other.
function restoreTab(tabId) {
  if (tabId == null || tabId < 0) return Promise.resolve([]);
  if (loadedTabs.has(tabId)) return Promise.resolve(found.get(tabId) || []);
  let p = restoreInflight.get(tabId);
  if (!p) {
    const key = TAB_KEY(tabId);
    p = (async () => {
      try {
        const saved = await chrome.storage.session.get([key, 'found']);
        const prev = found.get(tabId) || [];
        const stored = Array.isArray(saved[key]) ? saved[key] : Array.isArray(saved.found?.[tabId]) ? saved.found[tabId] : [];
        if (stored.length) {
          const merged = [...stored];
          const keys = new Set(merged.map((x) => x.key));
          for (const item of prev) if (!keys.has(item.key)) merged.push(item);
          found.set(tabId, merged.slice(-PER_TAB));
        }
      } catch {} // session storage unavailable: start with an empty list
      loadedTabs.add(tabId);
      return found.get(tabId) || [];
    })().finally(() => {
      if (restoreInflight.get(tabId) === p) restoreInflight.delete(tabId);
    });
    restoreInflight.set(tabId, p);
  }
  return p;
}

// Write immediately: MV3 service workers may suspend before a debounced timer fires.
function persistTab(tabId) {
  const list = found.get(tabId);
  if (list && list.length) {
    return chrome.storage.session.set({ [TAB_KEY(tabId)]: list }).catch(ignore); // best effort; the in-memory list still works
  }
  return chrome.storage.session.remove(TAB_KEY(tabId)).catch(ignore); // best effort cleanup
}

function clearTabMedia(tabId) {
  found.delete(tabId);
  loadedTabs.add(tabId);
  badge(tabId);
  return persistTab(tabId);
}

// Streams found on a tab show on that tab only; null falls back to the global (downloads) badge.
function badge(tabId) {
  const n = (found.get(tabId) || []).length;
  const { active = 0 } = snapshot.stats || {};
  const showStream = appState === 'ready' && cachedBadgeMode !== 'downloads' && n > 0 && (cachedBadgeMode === 'streams' || active === 0);
  const base = globalTitle();
  const title = n > 0 && appState === 'ready' ? `${base} · ${n} stream${n === 1 ? '' : 's'} on this tab` : base;
  const tabKey = `${showStream ? n : ''}\0${title}`;
  if (lastTabBadge.get(tabId) === tabKey) return;
  if (n > 0) lastTabBadge.set(tabId, tabKey);
  else lastTabBadge.delete(tabId);
  if (showStream) chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f80ed' }).catch(ignore); // the tab closed meanwhile
  chrome.action.setBadgeText({ tabId, text: showStream ? String(n) : null }).catch(ignore); // the tab closed meanwhile
  chrome.action.setTitle({ tabId, title }).catch(ignore); // the tab closed meanwhile
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function fmtBitrate(bps) {
  if (!bps) return '';
  return bps >= 1000000 ? `${(bps / 1000000).toFixed(1)} Mbps` : `${Math.round(bps / 1000)} kbps`;
}

/** Parse HLS master playlists (#EXT-X-STREAM-INF, #EXT-X-MEDIA, CODECS, FRAME-RATE) into selectable variants. */
function parseHlsMaster(text, baseUrl) {
  if (!text || !/#EXT-X-(STREAM-INF|MEDIA):/i.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const variants = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = line.slice('#EXT-X-MEDIA:'.length);
      const type = /TYPE=([A-Z]+)/i.exec(attrs)?.[1]?.toUpperCase();
      const uriMatch = /URI="([^"]+)"/i.exec(attrs);
      if (type === 'AUDIO' && uriMatch) {
        let url = uriMatch[1];
        try {
          url = new URL(url, baseUrl).href;
        } catch {
          continue;
        }
        if (seen.has(url)) continue;
        seen.add(url);
        const name = /NAME="([^"]+)"/i.exec(attrs)?.[1] || '';
        const lang = /LANGUAGE="([^"]+)"/i.exec(attrs)?.[1] || '';
        const label = ['Audio', name || lang].filter(Boolean).join(' · ');
        variants.push({ url, width: 0, height: 0, bandwidth: 0, quality: 'audio', label });
      }
      continue;
    }
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = line.slice('#EXT-X-STREAM-INF:'.length);
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) continue;
      uri = next;
      i = j;
      break;
    }
    if (!uri) continue;
    let url = uri;
    try {
      url = new URL(uri, baseUrl).href;
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const res = /RESOLUTION=(\d+)x(\d+)/i.exec(attrs);
    const bw = /BANDWIDTH=(\d+)/i.exec(attrs);
    const fps = /FRAME-RATE=([\d.]+)/i.exec(attrs);
    const codecs = /CODECS="([^"]+)"/i.exec(attrs);
    const name = /NAME="([^"]+)"/i.exec(attrs);
    const width = res ? +res[1] : 0;
    const height = res ? +res[2] : 0;
    const bandwidth = bw ? +bw[1] : 0;
    const fpsTag = fps && Number(fps[1]) >= 45 ? `${Math.round(Number(fps[1]))}fps` : '';
    const codecTag = codecs ? (/av01/i.test(codecs[1]) ? 'AV1' : /hvc1|hev1/i.test(codecs[1]) ? 'HEVC' : /vp0?9/i.test(codecs[1]) ? 'VP9' : '') : '';
    const label = [height ? `${height}p${fpsTag ? ' ' + fpsTag : ''}` : name ? name[1] : '', codecTag, fmtBitrate(bandwidth)].filter(Boolean).join(' · ') || 'Stream';
    variants.push({ url, width, height, bandwidth, label });
  }
  return variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth).slice(0, 12);
}

/** Parse DASH MPD <Representation> entries (inheriting <AdaptationSet mimeType/contentType>) into resolution/audio choices. */
function parseDashManifest(text) {
  if (!text || !/<Representation\b/i.test(text)) return [];
  const variants = [];
  const seen = new Set();
  const blocks = text.split(/(?=<AdaptationSet\b)/i);
  for (const block of blocks) {
    const adaptMatch = /^<AdaptationSet\b([^>]*)>/i.exec(block);
    const adaptAttrs = adaptMatch ? adaptMatch[1] : '';
    const adaptMime = /\bmimeType="([^"]+)"/i.exec(adaptAttrs)?.[1] || '';
    const adaptContent = /\bcontentType="([^"]+)"/i.exec(adaptAttrs)?.[1] || '';
    const adaptIsAudio = /^audio\//i.test(adaptMime) || /^audio$/i.test(adaptContent);
    const re = /<Representation\b([^>]*)>/gi;
    let m;
    while ((m = re.exec(block))) {
      const attrs = m[1];
      const h = /\bheight="(\d+)"/i.exec(attrs);
      const w = /\bwidth="(\d+)"/i.exec(attrs);
      const bw = /\bbandwidth="(\d+)"/i.exec(attrs);
      const mime = /\bmimeType="([^"]+)"/i.exec(attrs)?.[1] || adaptMime;
      const isAudio = adaptIsAudio || /^audio\//i.test(mime);
      const height = h ? +h[1] : 0;
      const width = w ? +w[1] : 0;
      const bandwidth = bw ? +bw[1] : 0;
      if (!height && !isAudio) continue;
      const key = isAudio ? `audio:${Math.round(bandwidth / 32000)}` : `video:${height}:${Math.round(bandwidth / 250000)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = [isAudio ? 'Audio' : `${height}p`, fmtBitrate(bandwidth)].filter(Boolean).join(' · ');
      variants.push({ url: '', width, height, bandwidth, quality: isAudio ? 'audio' : String(height), label });
    }
  }
  return variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth).slice(0, 12);
}

function manifestHasDrm(text, kind) {
  if (!text) return false;
  if (kind === 'hls') return /#EXT-X-KEY:[^\n]*METHOD=(?!NONE\b)/i.test(text) || /#EXT-X-SESSION-KEY:/i.test(text);
  return /<ContentProtection\b/i.test(text);
}

async function enrichManifest(tabId, key, url, kind, referer = '') {
  if (typeof fetch !== 'function') return;
  try {
    const headers = {};
    const auth = authFor(url);
    if (auth) headers.Authorization = auth;
    const fetchOpts = { signal: AbortSignal.timeout(3000), headers };
    if (referer && /^https?:/i.test(referer)) fetchOpts.referrer = referer;
    const res = await fetch(url, fetchOpts);
    if (!res.ok) return;
    const len = Number(res.headers?.get?.('content-length') || 0);
    if (len > MANIFEST_MAX_BYTES) return;
    const text = (await res.text()).slice(0, MANIFEST_MAX_BYTES);
    const variants = kind === 'hls' ? parseHlsMaster(text, url) : parseDashManifest(text);
    const drm = manifestHasDrm(text, kind);
    if (!variants.length && !drm) return;
    const list = found.get(tabId);
    const entry = list?.find((x) => x.key === key);
    if (!entry) return;
    if (variants.length) entry.variants = variants;
    if (drm) entry.drm = true;
    persistTab(tabId);
    for (const port of popups) port.postMessage({ type: 'media', tabId });
  } catch {} // manifest fetch is best-effort; fallback stays on the master URL
}

function classify(details) {
  const url = details.url;
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return null;
  const mime = header(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  const maybeMediaMime = /^(video|audio)\//.test(mime) || /mpegurl|dash\+xml|text\/vtt|x-subrip/.test(mime);
  if (!maybeMediaMime && !/\.(m3u8|mpd|vtt|srt|mp4|m4v|webm|mkv|mov|flv|avi|wmv|mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|$)/i.test(url)) {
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
  if (/^(text\/vtt|application\/x-subrip)$/.test(mime) || SUB_EXT.test(path)) {
    return { kind: 'subtitle', mime: mime || (/\.srt$/i.test(path) ? 'application/x-subrip' : 'text/vtt'), size: 0 };
  }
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
    restoreTab(details.tabId).then(() => {
      const list = found.get(details.tabId) || [];
      const key = details.url.replace(/([?&])(range|bytestart|byteend)=[^&]*/gi, '$1');
      if (list.some((x) => x.key === key)) return;
      const ref = details.documentUrl || details.initiator || '';
      list.push({ ...hit, url: details.url, key, frameId: details.frameId ?? 0, ...(ref ? { referer: ref } : {}), at: Date.now() });
      while (list.length > PER_TAB) list.shift();
      found.set(details.tabId, list);
      badge(details.tabId);
      persistTab(details.tabId);
      if (hit.kind === 'hls' || hit.kind === 'dash') {
        enrichManifest(details.tabId, key, details.url, hit.kind, ref);
      }
    });
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'object', 'other'] },
  ['responseHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' || info.url) toastReadyTabs.delete(tabId);
  if (info.audible !== undefined || info.url) evaluateAutoGentle().catch(ignore); // best-effort call/video throttle check
  if (!info.url) return;
  restoreTab(tabId).then(() => {
    if (!found.has(tabId)) return;
    found.delete(tabId);
    badge(tabId);
    persistTab(tabId);
  });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  toastReadyTabs.delete(tabId);
  loadPausedTabs().then(() => {
    if (!pausedTabs.delete(tabId)) return;
    savePausedTabs();
  });
  getRefreshWatch().then((w) => w?.tabId === tabId && setRefreshWatch(null));
  // Remove both in-memory and per-tab session entries even if the worker restarted.
  found.delete(tabId);
  loadedTabs.delete(tabId);
  lastTabBadge.delete(tabId);
  persistTab(tabId);
  evaluateAutoGentle().catch(ignore); // restore speed if an audible/meeting tab closed
});

async function sendMedia({ kind, pageUrl, mediaUrl = '', referer = '', title = '', quality = '', queueId = '', subtitles = [], tab = null }) {
  const info = await ensureApp();
  const target = mediaUrl || pageUrl;
  const body = {
    kind,
    pageUrl,
    mediaUrl,
    title,
    referer: referer || pageUrl,
    userAgent: navigator.userAgent,
    extraHeaders: browserClientHints(),
    authorization: authFor(target),
  };
  if (quality) body.quality = quality;
  if (queueId) body.queueId = queueId;
  if (Array.isArray(subtitles) && subtitles.length) body.subtitles = subtitles.slice(0, 6);
  if (kind === 'file' || kind === 'subtitle') {
    body.kind = 'file';
    body.cookies = await cookieHeader(target, tab);
  } else if (info.capture?.mediaUseCookies) {
    body.cookieList = await getCookiesFor(target, tab);
  }
  return post('/media', body);
}

/** Best guess for "the video on this page". */
async function pickForTab(tab, frameUrl = '', src = '') {
  const where = /^https?:/i.test(frameUrl) ? frameUrl : tab.url;
  if (isVideoSite(where)) return { kind: 'page', pageUrl: where, title: tab.title };
  if (isVideoSite(tab.url)) return { kind: 'page', pageUrl: tab.url, title: tab.title };
  if (/^https?:/i.test(src) && !FRAGMENT.test(src)) {
    if (/\.m3u8(\?|$)/i.test(src)) return { kind: 'hls', pageUrl: tab.url, mediaUrl: src, referer: where, title: tab.title };
    if (/\.mpd(\?|$)/i.test(src)) return { kind: 'dash', pageUrl: tab.url, mediaUrl: src, referer: where, title: tab.title };
    return { kind: 'file', pageUrl: tab.url, mediaUrl: src, referer: where, title: tab.title };
  }
  // blob: sources come from MediaSource; the manifest the player fetched is the real address.
  const list = (await restoreTab(tab.id)).slice().reverse();
  const stream = list.find((x) => x.kind === 'hls' || x.kind === 'dash');
  if (stream) return { kind: stream.kind, pageUrl: tab.url, mediaUrl: stream.url, referer: where, title: tab.title };
  const file = list.filter((x) => x.kind === 'file').sort((a, b) => b.size - a.size)[0];
  if (file) return { kind: 'file', pageUrl: tab.url, mediaUrl: file.url, referer: where, title: tab.title };
  return { kind: 'page', pageUrl: where, title: tab.title };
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
    // When the toolbar popup will not open (some window managers), the same page works as a tab.
    chrome.contextMenus.create({ id: 'popupTab', title: 'Open Rea DM in a tab', contexts: ['action'] });
  });
  ping(true);
});

async function sendOne(url, tab, { ask = false } = {}) {
  await ensureApp();
  const p = await prefs();
  const isIncognito = !!tab?.incognito;
  const body = {
    url,
    referer: isIncognito ? '' : tab?.url || '',
    pageUrl: isIncognito ? '' : tab?.url || '',
    cookies: await cookieHeader(url, tab),
    userAgent: navigator.userAgent,
    extraHeaders: browserClientHints(),
    authorization: authFor(url),
    ask: ask || p.ask || (isIncognito && p.incognitoAsk) || undefined,
  };
  afterAdd(await post('/add', body), body, tab?.id);
}

/** Open the link picker on the page; it sends the chosen links back with "pickedLinks". */
async function pickLinks(tab, selectionOnly = false) {
  const info = await ensureApp();
  const queues = info?.queues || appInfo?.queues || [];
  const streams = (await restoreTab(tab.id)).filter((x) => x.kind !== 'subtitle').map((x) => ({ url: x.url, kind: x.kind }));
  await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    args: [selectionOnly, queues, streams],
    func: (sel, q, st) => (window.__reaDmPickerArgs = { selectionOnly: sel, queues: q, streams: st }),
  });
  await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files: ['picker.js'] });
}

async function sendLinks(tab, links, { queueId = '', direct = false, startNow = false } = {}) {
  await ensureApp();
  // Cookies per host, so links on other sites get the right session.
  const hosts = [...new Set(links.map((l) => new URL(l.url).origin))].slice(0, 30);
  const cookieMap = {};
  for (const origin of hosts) cookieMap[new URL(origin).host] = await cookieHeader(origin + '/', tab);
  const auth = tab?.url ? authFor(tab.url) : undefined;
  const payload = {
    links,
    referer: tab?.incognito ? '' : tab?.url || '',
    title: tab?.title || '',
    userAgent: navigator.userAgent,
    cookieMap,
    ...(auth ? { authorization: auth } : {}),
    ...(queueId ? { queueId } : {}),
    ...(direct ? { direct: true, startNow: !!startNow } : {}),
  };
  const r = await post('/links', payload);
  const detail = direct ? (startNow ? 'Added to queue and started.' : 'Added to queue in Rea DM.') : 'Pick what to download in the app.';
  if (tab?.id != null) notice(tab.id, { text: `${links.length} link${links.length === 1 ? '' : 's'} sent to Rea DM`, detail });
  if (direct && startNow) startPolling();
  return r;
}

/** Collect media/downloadable links across highlighted tabs or all open tabs in the current window. */
async function grabWindowTabs() {
  await ensureApp();
  const highlighted = await chrome.tabs.query({ currentWindow: true, highlighted: true });
  const tabs = highlighted.length > 1 ? highlighted : await chrome.tabs.query({ currentWindow: true });
  const webTabs = tabs.filter((t) => /^https?:/i.test(t.url || ''));
  if (!webTabs.length) throw new Error('No web tabs open in this window');
  const activeTab = webTabs.find((t) => t.active) || webTabs[0];
  const links = [];
  const seen = new Set();
  const push = (url, text) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ url, text: String(text || '').slice(0, 200) });
  };
  for (const t of webTabs) {
    const sniffed = (await restoreTab(t.id)).filter((x) => x.kind !== 'subtitle');
    if (sniffed.length) {
      for (const s of sniffed) push(s.url, t.title || hostOf(s.url));
    } else if (isVideoSite(t.url) || MEDIA_EXT.test(new URL(t.url).pathname) || /\.(zip|rar|7z|tar|gz|pdf|exe|msi|dmg|iso|apk|jpg|jpeg|png|webp|gif)$/i.test(new URL(t.url).pathname)) {
      push(t.url, t.title || hostOf(t.url));
    }
  }
  if (!links.length) {
    for (const t of webTabs) push(t.url, t.title || hostOf(t.url));
  }
  return sendLinks(activeTab, links);
}

/** The toolbar popup, or the same page in a tab where a popup cannot open. */
function openPopup() {
  return Promise.resolve()
    .then(() => chrome.action.openPopup())
    .catch(() => chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }));
}

/** Errors from things the person clicked: say it in the page, with a fix where there is one. */
function report(tab, e) {
  const actions = [];
  if (e.code === 'offline') actions.push({ label: 'Start Rea DM', op: ['launch', {}] });
  if (e.code === 'appTooOld') actions.push({ label: 'Get the update', op: ['releases', {}] });
  if (e.code === 'unpaired') actions.push({ label: 'Pair', op: ['popup', {}] });
  notice(tab?.id, { text: 'Rea DM', detail: e.message, kind: 'error', actions, ms: 8000 });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const id = info.menuItemId;
  if (id === 'popupTab') return void chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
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
  await Promise.all([loadConn(), loadPausedTabs()]);
  const info = await ping(true);
  const p = await prefs();
  return {
    ...connView(),
    connected: !!info,
    port: p.port,
    browser: browserName(),
    stats: info?.stats || null,
    throttle: snapshot.throttle || info?.throttle || null,
    skipSites: info?.capture?.captureSkipSites || [],
    siteRules: info?.capture?.siteRules || [],
    queues: info?.queues || [],
    releases: RELEASES,
    snoozeUntil: p.snoozeUntil > Date.now() ? p.snoozeUntil : 0,
    pausedTabs: [...pausedTabs],
    authCount: authByHost.size,
    useLogins,
    badgeMode: p.badgeMode,
    completeToast: p.completeToast,
    incognitoAsk: p.incognitoAsk,
    videoBtnPos: p.videoBtnPos,
    videoBtnSkipSites: p.videoBtnSkipSites,
    loginAllowSites: p.loginAllowSites,
    autoGentleMedia: p.autoGentleMedia,
    autoGentleKB: p.autoGentleKB,
    autoGentleActive,
  };
}

const handlers = {
  contentConfig: async (_msg, sender) => {
    const [info, p] = await Promise.all([ping(), prefs()]);
    const host = hostOf(sender.tab?.url || '');
    const hidden = !!host && (p.videoBtnSkipSites || []).some((pat) => wildcard(pat, host));
    return {
      mediaButton: info ? info.capture?.mediaButton !== false : true,
      videoBtnPos: p.videoBtnPos || 'top-right',
      hidden,
      isPlaylist: isPlaylistUrl(sender.tab?.url || ''),
    };
  },
  hideVideoBtnOnSite: async (msg, sender) => {
    const host = (typeof msg.host === 'string' && msg.host.trim().toLowerCase()) || hostOf(sender.tab?.url || '');
    if (!host) return {};
    const p = await prefs();
    const list = new Set(p.videoBtnSkipSites || []);
    list.add(host);
    await chrome.storage.local.set({ videoBtnSkipSites: [...list] });
    return { videoBtnSkipSites: [...list] };
  },
  linkClick: (msg, sender) => {
    if (typeof msg.url !== 'string') return {};
    const checksum = typeof msg.checksum === 'string' && /^(sha512|sha256|sha1|md5):[0-9a-f]{32,128}$/i.test(msg.checksum) ? msg.checksum.toLowerCase() : '';
    const now = Date.now();
    for (const [u, c] of clicks) if (now - c.at > 10000) clicks.delete(u);
    while (clicks.size >= 200) clicks.delete(clicks.keys().next().value);
    clicks.set(msg.url, { alt: !!msg.alt, shift: !!msg.shift, tabId: sender.tab?.id ?? -1, checksum, at: now });
    return {};
  },
  videoButton: async (msg, sender) => {
    if (!sender.tab) throw new Error('No tab');
    const pick = msg.item
      ? { kind: msg.item.kind, pageUrl: sender.tab.url, mediaUrl: msg.item.url, referer: sender.url, title: sender.tab.title }
      : await pickForTab(sender.tab, sender.url, msg.src);
    return sendMedia({ ...pick, quality: msg.quality || '', queueId: msg.queueId || '', subtitles: msg.subtitles || [], tab: sender.tab });
  },
  tabMedia: async (_msg, sender) => {
    const items = await restoreTab(sender.tab?.id);
    const url = sender.tab?.url || '';
    return { items, videoSite: isVideoSite(url), isPlaylist: isPlaylistUrl(url) };
  },
  mediaList: async (msg) => {
    const items = await restoreTab(msg.tabId);
    const tab = await chrome.tabs.get(msg.tabId);
    return { items, videoSite: isVideoSite(tab.url), isPlaylist: isPlaylistUrl(tab.url), pageUrl: tab.url, title: tab.title };
  },
  clearTabMedia: async (msg) => {
    await clearTabMedia(msg.tabId);
    return {};
  },
  sendMedia: async (msg) => {
    const tab = await chrome.tabs.get(msg.tabId);
    const pick = msg.item
      ? { kind: msg.item.kind, pageUrl: tab.url, mediaUrl: msg.item.url, referer: msg.item.referer || tab.url, title: tab.title }
      : { kind: 'page', pageUrl: tab.url, title: tab.title };
    return sendMedia({ ...pick, quality: msg.quality || '', queueId: msg.queueId || '', subtitles: msg.subtitles || [], tab });
  },
  exportProfiles: async () => {
    let remote;
    try {
      remote = await call('GET', '/profiles');
    } catch (e) {
      if (e?.code === ERR.NOT_FOUND) throw new AppError('Update or restart your Rea DM app to export Site Profiles.', ERR.NOT_FOUND);
      throw e;
    }
    const p = await prefs();
    const bySite = new Map((remote.profiles || []).map((r) => [r.site, { ...r }]));
    for (const s of p.videoBtnSkipSites || []) {
      const cur = bySite.get(s) || { site: s };
      cur.hideVideoBtn = true;
      bySite.set(s, cur);
    }
    for (const s of p.loginAllowSites || []) {
      const cur = bySite.get(s) || { site: s };
      cur.allowAuth = true;
      bySite.set(s, cur);
    }
    return { version: 1, exportedAt: Date.now(), profiles: [...bySite.values()] };
  },
  importProfiles: async (msg) => {
    const profiles = Array.isArray(msg.profiles) ? msg.profiles : [];
    let r;
    try {
      r = await post('/profiles', { profiles });
    } catch (e) {
      if (e?.code === ERR.NOT_FOUND) throw new AppError('Update or restart your Rea DM app to import Site Profiles.', ERR.NOT_FOUND);
      throw e;
    }
    const hideSites = profiles.filter((x) => x?.hideVideoBtn && x.site).map((x) => String(x.site).toLowerCase());
    const authSites = profiles.filter((x) => x?.allowAuth && x.site).map((x) => String(x.site).toLowerCase());
    await chrome.storage.local.set({ videoBtnSkipSites: [...new Set(hideSites)], loginAllowSites: [...new Set(authSites)] });
    if (appInfo?.capture) {
      appInfo.capture.siteRules = r.siteRules || [];
      appInfo.capture.captureSkipSites = r.captureSkipSites || [];
    }
    return r;
  },
  quickAdd: async (msg) => {
    const url = String(msg.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('Enter an http:// or https:// address');
    if (isVideoSite(url)) {
      await sendMedia({ kind: 'page', pageUrl: url, title: '' });
      return { kind: 'media' };
    }
    const tab = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    await sendOne(url, tab, { ask: !!msg.ask });
    return { kind: 'file' };
  },
  status: () => status(),
  pairStart: () => pairStart(),
  pairConfirm: (msg) => pairConfirm(String(msg.code || '')),
  pairCancel: () => pairCancel(),
  clearNotice: () => (notify(''), {}),
  launch: async () => ({ connected: !!(await launchApp()), state: appState }),
  detectPort: async () => ({ port: await detectPort(), state: appState }),
  setSnooze: (msg) => setSnooze(msg.minutes),
  toggleTabPause: async (msg) => {
    const tabId = Number(msg.tabId);
    if (!Number.isFinite(tabId) || tabId < 0) throw new Error('Valid tab required');
    await loadPausedTabs();
    const paused = !pausedTabs.has(tabId);
    if (paused) pausedTabs.add(tabId);
    else pausedTabs.delete(tabId);
    await savePausedTabs();
    return { tabId, paused, pausedTabs: [...pausedTabs] };
  },
  clearAuth: () => {
    authByHost.clear();
    return { authCount: 0 };
  },
  appAction: async (msg) => {
    try {
      const r = await post('/app', { action: msg.action, limitKB: msg.limitKB, durationMin: msg.durationMin });
      if (msg.action !== 'focus') startPolling();
      return r;
    } catch (e) {
      if (e?.code === ERR.NOT_FOUND) {
        appActionUnsupported = true;
        throw new AppError('Your running Rea DM app is an older build. Update or restart Rea DM to use this control.', ERR.NOT_FOUND);
      }
      throw e;
    }
  },
  grabWindowTabs: () => grabWindowTabs(),
  openShortcuts: async () => {
    const isFx = /Firefox/i.test(navigator.userAgent);
    await chrome.tabs.create({ url: isFx ? 'about:addons' : 'chrome://extensions/shortcuts' });
    return {};
  },
  skipSite: (msg) =>
    post('/skip-site', { host: msg.host, skip: !!msg.skip }).then((res) => {
      if (appInfo?.capture && Array.isArray(res.captureSkipSites)) appInfo.capture.captureSkipSites = res.captureSkipSites;
      return res;
    }),
  siteRule: (msg) => {
    const body = { host: msg.host, queueId: msg.queueId || '', quality: msg.quality || '', remove: !!msg.remove };
    if (msg.maxConnections !== undefined) body.maxConnections = Number(msg.maxConnections) || 0;
    if (msg.maxConcurrent !== undefined) body.maxConcurrent = Number(msg.maxConcurrent) || 0;
    if (Array.isArray(msg.captureExts)) body.captureExts = msg.captureExts;
    return post('/site-rule', body).then((res) => {
      if (appInfo?.capture) appInfo.capture.siteRules = res.siteRules;
      return res;
    });
  },
  control: async (msg) => {
    try {
      const r = await post('/control', { id: msg.id, action: msg.action });
      startPolling();
      return r;
    } catch (e) {
      if (msg.action === 'remove' && (e?.code === ERR.BAD_REQUEST || /unknown action/i.test(e?.message || ''))) {
        throw new AppError('Your running Rea DM app is an older build. Update or restart Rea DM to remove items from the extension.', e.code || ERR.BAD_REQUEST);
      }
      throw e;
    }
  },
  pickLinks: async (msg) => {
    const tab = await chrome.tabs.get(msg.tabId);
    await pickLinks(tab, false);
    return {};
  },
  pickedLinks: async (msg, sender) => {
    const links = (Array.isArray(msg.links) ? msg.links : []).filter((l) => l && /^https?:/i.test(l.url)).slice(0, 10000);
    if (!links.length) throw new Error('No links picked');
    return sendLinks(sender.tab, links, { queueId: msg.queueId || '', direct: !!msg.direct, startNow: !!msg.startNow });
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
    handler(msg, sender).then(reply, (e) => reply({ mediaButton: false, error: e?.message || String(e) }));
    return true;
  }
  answer(reply, Promise.resolve().then(() => handler(msg, sender)));
  return true;
});

// Defer initial icon draw so top-level service worker startup never blocks on canvas/action APIs.
setTimeout(drawToolbar, 0);
ping(true);
// A pairing that was waiting when the worker stopped carries on.
loadConn().then(() => conn.pairing && watchPairing());
