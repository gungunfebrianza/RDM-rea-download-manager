'use strict';

const DEFAULT_PORT = 47831;
const PASS_THROUGH_TTL_MS = 60000;
const MAX_PASS_THROUGH = 200;
let appInfo = null; // last /ping answer
let appInfoAt = 0;
let pingInFlight = null;
const passThrough = new Map(); // url -> expiresAt (re-issued to browser after app failure)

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

async function prefs() {
  const p = await chrome.storage.local.get({ enabled: true, port: DEFAULT_PORT });
  return p;
}

async function base() {
  return `http://127.0.0.1:${(await prefs()).port}`;
}

async function ping(force = false) {
  if (!force && appInfo && Date.now() - appInfoAt < 15000) return appInfo;
  if (pingInFlight) return pingInFlight;
  pingInFlight = (async () => {
    try {
      const res = await fetch(`${await base()}/ping`, { signal: AbortSignal.timeout(1500) });
      appInfo = res.ok ? await res.json() : null;
    } catch {
      appInfo = null;
    }
    appInfoAt = Date.now();
    return appInfo;
  })().finally(() => {
    pingInFlight = null;
  });
  return pingInFlight;
}

async function post(path, body) {
  const res = await fetch(`${await base()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Rea DM answered ${res.status}`);
  return res.json();
}

async function cookieHeader(url) {
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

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

function shouldCapture(item, cfg) {
  const url = item.finalUrl || item.url;
  if (!/^https?:/i.test(url)) return false; // blob:, data:, file:, ftp: stay in the browser
  if (item.byExtensionId === chrome.runtime.id) return false;
  if (takePassThrough(url)) return false;
  if (!cfg.captureEnabled) return false;
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {} // not a URL: no host to match
  if ((cfg.captureSkipSites || []).some((s) => wildcard(s, host))) return false;
  const min = (cfg.captureMinSizeKB || 0) * 1024;
  if (min && item.totalBytes > 0 && item.totalBytes < min) return false;
  return (cfg.captureExts || []).includes(extOf(nameFrom(item)));
}

chrome.downloads.onCreated.addListener(async (item) => {
  if (!(await prefs()).enabled) return;
  const info = await ping();
  if (!info || !shouldCapture(item, info.capture || {})) return;

  const url = item.finalUrl || item.url;
  await chrome.downloads.cancel(item.id).catch(() => {}); // already finished or removed by the browser
  await chrome.downloads.erase({ id: item.id }).catch(() => {}); // already finished or removed by the browser
  try {
    await post('/add', {
      url,
      referer: item.referrer || '',
      cookies: await cookieHeader(url),
      userAgent: navigator.userAgent,
      filename: nameFrom(item) || undefined,
      size: item.totalBytes > 0 ? item.totalBytes : undefined,
      mime: item.mime || '',
    });
  } catch {
    // App went away between ping and hand-off: give the download back to the browser.
    markPassThrough(url);
    Promise.resolve(chrome.downloads.download({ url })).catch(() => passThrough.delete(url));
  }
});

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
    .catch(() => {}); // session storage unavailable: start with an empty list
  return restored;
}

// Write immediately: MV3 service workers may suspend before a debounced timer fires.
function persist() {
  return chrome.storage.session.set({ found: Object.fromEntries(found) }).catch(() => {}); // persisting is best effort; the in-memory list still works
}

function badge(tabId) {
  const n = (found.get(tabId) || []).length;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f80ed' }).catch(() => {}); // the tab closed meanwhile
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {}); // the tab closed meanwhile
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
  // A worker woken by this event has an empty map: load first, or the saved entry survives.
  restore().then(() => {
    if (!found.has(tabId)) return;
    found.delete(tabId);
    persist();
  });
});

async function sendMedia({ kind, pageUrl, mediaUrl = '', title = '' }) {
  const info = await ping(true);
  if (!info) throw new Error('Rea DM is not running');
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

// ---------- context menus ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'link', title: 'Download with Rea DM', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'media', title: 'Download media with Rea DM', contexts: ['video', 'audio'] });
    chrome.contextMenus.create({ id: 'image', title: 'Download image with Rea DM', contexts: ['image'] });
    chrome.contextMenus.create({ id: 'pageVideo', title: 'Download the video on this page with Rea DM', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'all', title: 'Download all links with Rea DM', contexts: ['page', 'selection'] });
  });
});

async function sendOne(url, tab) {
  if (!(await ping(true))) return notifyMissing(tab);
  await post('/add', {
    url,
    referer: tab?.url || '',
    cookies: await cookieHeader(url),
    userAgent: navigator.userAgent,
  });
}

async function sendAllLinks(tab, selectionOnly = false) {
  if (!(await ping(true))) return notifyMissing(tab);
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [selectionOnly],
    func: (onlySelection) => {
      const sel = window.getSelection();
      const inSel = (el) => !onlySelection || (sel && sel.rangeCount && sel.containsNode(el, true));
      const out = [];
      for (const a of document.querySelectorAll('a[href]')) {
        if (inSel(a)) out.push({ url: a.href, text: (a.textContent || a.title || '').trim().slice(0, 200) });
      }
      for (const m of document.querySelectorAll('video[src], audio[src], source[src], img[src]')) {
        if (inSel(m)) out.push({ url: m.currentSrc || m.src, text: m.alt || m.title || '' });
      }
      const seen = new Set();
      return out.filter((l) => /^https?:/i.test(l.url) && !seen.has(l.url) && seen.add(l.url));
    },
  });
  // Cookies per host, so links on other sites get the right session.
  const hosts = [...new Set(result.map((l) => new URL(l.url).origin))].slice(0, 30);
  const cookieMap = {};
  for (const origin of hosts) cookieMap[new URL(origin).host] = await cookieHeader(origin + '/');
  await post('/links', { links: result, referer: tab.url, title: tab.title, userAgent: navigator.userAgent, cookieMap });
}

async function notifyMissing(tab) {
  if (!tab?.id) return;
  chrome.scripting
    .executeScript({ target: { tabId: tab.id }, func: () => alert('Rea Download Manager is not running.') })
    .catch(() => {}); // pages like chrome:// refuse scripts; nothing else to tell
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const id = info.menuItemId;
  const run =
    id === 'link'
      ? isVideoSite(info.linkUrl)
        ? sendMedia({ kind: 'page', pageUrl: info.linkUrl })
        : sendOne(info.linkUrl, tab)
      : id === 'image'
        ? sendOne(info.srcUrl, tab)
        : id === 'media' || id === 'pageVideo'
          ? pickForTab(tab, info.frameUrl, id === 'media' ? info.srcUrl : '').then(sendMedia)
          : sendAllLinks(tab, !!info.selectionText);
  run.catch((e) => console.warn('Rea DM:', e));
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  const answer = (p) =>
    p.then(
      (r) => reply({ ok: true, ...r }),
      (e) => reply({ ok: false, error: e.message })
    );
  if (msg.type === 'contentConfig') {
    ping().then((info) => reply({ mediaButton: info ? info.capture?.mediaButton !== false : true }));
    return true;
  }
  if (msg.type === 'videoButton' && sender.tab) {
    answer(pickForTab(sender.tab, sender.url, msg.src).then(sendMedia));
    return true;
  }
  if (msg.type === 'mediaList') {
    answer(
      restore().then(async () => {
        const tab = await chrome.tabs.get(msg.tabId);
        return { items: found.get(msg.tabId) || [], videoSite: isVideoSite(tab.url), pageUrl: tab.url, title: tab.title };
      })
    );
    return true;
  }
  if (msg.type === 'sendMedia') {
    answer(
      chrome.tabs.get(msg.tabId).then((tab) =>
        sendMedia(msg.item ? { kind: msg.item.kind, pageUrl: tab.url, mediaUrl: msg.item.url, title: tab.title } : { kind: 'page', pageUrl: tab.url, title: tab.title })
      )
    );
    return true;
  }
  if (msg.type === 'status') {
    ping(true).then((info) =>
      reply({
        connected: !!info,
        version: info?.version,
        stats: info?.stats || null,
        skipSites: info?.capture?.captureSkipSites || [],
      })
    );
    return true;
  }
  if (msg.type === 'skipSite') {
    answer(
      post('/skip-site', { host: msg.host, skip: !!msg.skip }).then((res) => {
        if (appInfo?.capture && Array.isArray(res.captureSkipSites)) {
          appInfo.capture.captureSkipSites = res.captureSkipSites;
        }
        return res;
      })
    );
    return true;
  }
  if (msg.type === 'allLinks') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) =>
      sendAllLinks(tab).then(
        () => reply({ ok: true }),
        (e) => reply({ ok: false, error: e.message })
      )
    );
    return true;
  }
});
