'use strict';

const $ = (id) => document.getElementById(id);
const KIND = { hls: 'HLS', dash: 'DASH', subtitle: 'SUB' };
const TABS = ['page', 'downloads', 'settings'];
let tab = null;
let status = null;
let snapshot = null;
let dlFilter = 'all';

const ICONS = {
  ready: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  offline: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 6v8m0 4h.01"/></svg>',
  checking: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="5"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5v14l12-7z"/></svg>',
  open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  page: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>',
};

const msg = (m, timeoutMs = 6000) => {
  let timer = 0;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `Background worker did not respond to "${m?.type || '?'}" within ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
  });
  return Promise.race([
    Promise.resolve()
      .then(() => chrome.runtime.sendMessage(m))
      .then((r) => r || { ok: false, error: 'Empty response from background worker' })
      .catch((e) => ({ ok: false, error: e?.message || String(e) })), // worker restarting: show the error
    timeout,
  ]).finally(() => clearTimeout(timer));
};
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};

function sizeText(n) {
  if (!n || n < 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`; // 2.4 MB, 100 KB
}

function fmtEta(remBytes, speed) {
  if (!remBytes || remBytes <= 0 || !speed || speed <= 0) return '';
  const sec = Math.ceil(remBytes / speed);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function shortName(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
  } catch {
    return url;
  }
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

const WILDCARD_CACHE = new Map();
function wildcardMatch(pattern, host) {
  let re = WILDCARD_CACHE.get(pattern);
  if (!re) {
    re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    if (WILDCARD_CACHE.size > 200) WILDCARD_CACHE.clear();
    WILDCARD_CACHE.set(pattern, re);
  }
  return re.test(host);
}

/** "1080p" from parsed variants or from the address when the site names its streams that way. */
function qualityOf(item) {
  if (item.variants?.length) return Math.max(...item.variants.map((v) => v.height || 0));
  const m = /(?:^|[^\d])(2160|1440|1080|720|540|480|360|240)p?(?:[^\d]|$)/.exec(item.url);
  return m ? +m[1] : 0;
}

function kindLabel(item) {
  if (KIND[item.kind]) return KIND[item.kind];
  let ext = null;
  try {
    ext = /\.([a-z0-9]{2,4})$/i.exec(new URL(item.url).pathname);
  } catch {} // not a URL: fall back to the MIME type
  return (ext ? ext[1] : (item.mime || 'file').split('/')[1] || 'file').toUpperCase().slice(0, 4);
}

function iconButton(icon, label, onClick) {
  const b = el('button', { className: 'icon', title: label, type: 'button' });
  b.setAttribute('aria-label', label);
  b.innerHTML = ICONS[icon];
  b.addEventListener('click', onClick);
  return b;
}

/** Show a short success state on a button, then put it back. */
function flash(btn, text, ok = true) {
  const before = btn.textContent;
  btn.textContent = text;
  btn.classList.toggle('done', ok);
  setTimeout(() => {
    btn.textContent = before;
    btn.classList.remove('done');
    btn.disabled = false;
  }, 1400);
}

function setStatus(text, sub = '') {
  $('status').textContent = text;
  $('sub').textContent = sub;
}

// ---------- header, fix panel, pairing ----------

function drawState() {
  const s = status?.state || 'checking';
  const look = s === 'ready' ? 'ready' : s === 'offline' ? 'offline' : s === 'checking' ? 'checking' : 'warn';
  $('stateIcon').className = `state ${look}`;
  $('stateIcon').innerHTML = ICONS[look];
  const text = {
    checking: 'Checking…',
    ready: 'Connected to Rea DM',
    offline: 'Rea DM is not running',
    unpaired: 'Pair with Rea DM',
    appTooOld: 'The Rea DM app needs an update',
    extTooOld: 'This extension needs an update',
  };
  const stats = snapshot?.stats || status?.stats;
  const sub =
    s === 'ready'
      ? [status.version && `App ${status.version}`, stats?.active > 0 ? `${stats.active} downloading · ${sizeText(stats.speed) || '0 B'}/s` : 'Idle'].filter(Boolean).join(' · ')
      : `Extension ${status?.extVersion || ''}${status?.port ? ` · port ${status.port}` : ''}`;
  setStatus(text[s] || s, sub);
  drawFix(s);
  drawNote();
  $('diag').textContent = diagnostics();
  const ready = s === 'ready';
  const webTab = /^https?:/.test(tab?.url || '');
  $('openApp').hidden = !ready;
  $('quickSend').disabled = !ready;
  $('pageVideo').disabled = !ready || !webTab;
  $('pick').disabled = !ready || !webTab;
  $('grabTabs').disabled = !ready;
  $('ruleBox').hidden = !ready || !hostOf(tab?.url || '');
  $('dlControls').hidden = !ready;
  $('dlFilters').hidden = !ready;
  drawSnooze();
  drawThrottle();
  drawAuthStatus();
  drawVideoBtnReset();
}

function drawSnooze() {
  const snoozed = !!(status?.snoozeUntil && status.snoozeUntil > Date.now());
  const tabPaused = !!(tab && Array.isArray(status?.pausedTabs) && status.pausedTabs.includes(tab.id));
  const untilStr = snoozed ? new Date(status.snoozeUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  $('snoozeLabel').textContent = snoozed ? `Snoozed until ${untilStr}` : tabPaused ? 'Paused on this tab' : 'Snooze capture';
  $('snooze15').hidden = snoozed;
  $('snooze60').hidden = snoozed;
  $('snoozeResume').hidden = !snoozed;
  $('pauseTab').hidden = !tab || !/^https?:/.test(tab.url || '');
  $('pauseTab').textContent = tabPaused ? 'Resume tab' : 'This tab';
}

function drawThrottle() {
  const th = snapshot?.throttle || status?.throttle;
  const sel = $('gentleMode');
  const temp = th?.tempThrottle;
  const eff = th?.effectiveLimitKB || 0;
  if (!temp && !eff) {
    sel.value = '0';
    sel.options[0].textContent = 'Full speed';
    return;
  }
  const limit = temp ? temp.limitKB : eff;
  const rem = temp?.until ? Math.max(1, Math.ceil((temp.until - Date.now()) / 60000)) : 0;
  const match = temp && [...sel.options].find((o) => o.value.startsWith(`${limit}:`));
  if (match) {
    sel.value = match.value;
    sel.options[0].textContent = 'Full speed';
  } else {
    sel.options[0].textContent = `Limited: ${limit >= 1024 ? `${(limit / 1024).toFixed(1)} MB/s` : `${limit} KB/s`}${rem ? ` (${rem}m)` : ''}`;
    sel.value = '0';
  }
}

function drawAuthStatus() {
  const on = $('useLogins').checked;
  $('loginBox').hidden = !on;
  const n = status?.authCount || 0;
  $('authStatus').textContent = `${n} site${n === 1 ? '' : 's'} in memory`;
  $('clearAuth').disabled = n === 0;
}

function drawVideoBtnReset() {
  const hidden = status?.videoBtnSkipSites || [];
  $('videoBtnResetRow').hidden = !hidden.length;
  if (hidden.length) {
    $('videoBtnHiddenText').textContent = `Video button hidden on ${hidden.length} site${hidden.length === 1 ? '' : 's'}.`;
  }
}

// ---------- one message slot ----------
// Everything the popup has to say goes here: the worker's notice (pairing,
// connection), a failed click in this popup, or an outdated extension. The
// newest wins, so one message never silently erases another.
let localNote = null; // { text, kind, at }
let legacyDismissed = false;

function note(text, kind = 'error') {
  localNote = text ? { text, kind, at: Date.now() } : null;
  drawNote();
}

const isFirefox = /Firefox/i.test(navigator.userAgent);
const extensionsPageUrl = () => (isFirefox ? 'about:addons' : `chrome://extensions/?id=${chrome.runtime.id}`);

function drawNote() {
  const worker = status?.notice || null;
  const latest = [localNote, worker].filter(Boolean).sort((a, b) => b.at - a.at)[0];
  const update = status?.update && {
    text: `Rea DM ships a newer extension (${status.update}; this one is ${status.extVersion}). Reload it on the extensions page.`,
    kind: 'info',
    action: ['Open', () => chrome.tabs.create({ url: extensionsPageUrl() })],
  };
  const legacy =
    !legacyDismissed &&
    status?.state === 'ready' &&
    status?.legacyApp && {
      text: 'Your running Rea DM app is an older build. Update or restart Rea DM for live SSE, Pause/Resume all, Gentle Mode, Remove, and Site Profiles.',
      kind: 'info',
    };
  const n = latest || update || legacy;
  $('note').hidden = !n;
  if (!n) return;
  $('note').className = `note ${n.kind || ''}`;
  $('noteText').textContent = n.text;
  $('noteAction').hidden = !n.action;
  if (n.action) {
    $('noteAction').textContent = n.action[0];
    $('noteAction').onclick = n.action[1];
  }
  $('noteClose').hidden = n === update;
}

function dismissNote() {
  if (!localNote && !status?.notice && !status?.update && status?.legacyApp) legacyDismissed = true;
  localNote = null;
  if (status?.notice) {
    status.notice = null;
    msg({ type: 'clearNotice' });
  }
  drawNote();
}

// ---------- the fix panel: what to do in the current state ----------

function drawFix(state) {
  const box = $('fix');
  const row = el('div', { className: 'row' });
  const button = (text, onClick, primary = true) => {
    const b = el('button', { className: `btn small ${primary ? '' : 'ghost'}`, type: 'button', textContent: text });
    b.addEventListener('click', async () => {
      b.disabled = true;
      localNote = null;
      try {
        await onClick(b);
      } finally {
        b.disabled = false;
      }
    });
    return b;
  };
  if (state === 'ready' || state === 'checking') {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (state === 'offline') {
    row.append(
      button('Start Rea DM', async (b) => {
        b.textContent = 'Starting…';
        await msg({ type: 'launch' });
        await refresh();
      }),
      button(
        'Find the app',
        async (b) => {
          b.textContent = 'Looking…';
          const r = await msg({ type: 'detectPort' });
          if (r.port) $('port').value = r.port;
          await refresh();
        },
        false
      ),
      button('Retry', () => refresh(), false)
    );
    box.replaceChildren(el('p', { textContent: 'Downloads stay in the browser until the app is running.' }), row);
  } else if (state === 'unpaired' && status.pairing) {
    // A request is waiting (it survives this popup closing): Allow in the app, or type the code.
    const p = status.pairing;
    if (box.dataset.request === p.requestId && box.contains(document.activeElement)) return drawTries(box, p); // do not wipe what is being typed
    box.dataset.request = p.requestId;
    const code = el('input', { type: 'text', id: 'code', inputMode: 'numeric', autocomplete: 'off', maxLength: 7, placeholder: '000 000' });
    code.setAttribute('aria-label', 'Pairing code');
    let sending = false;
    const confirm = async () => {
      if (sending) return;
      sending = true;
      const r = await msg({ type: 'pairConfirm', code: code.value });
      sending = false;
      if (!r.ok) {
        if (r.code === 'offline' || r.code === '') note(r.error); // the worker's notice covers the rest
        code.select();
      }
    };
    code.addEventListener('keydown', (e) => e.key === 'Enter' && confirm());
    code.addEventListener('input', () => code.value.replace(/\D/g, '').length === 6 && confirm());
    row.append(code, button('Pair', confirm), button('Cancel', () => msg({ type: 'pairCancel' }), false));
    const lead = p.check
      ? el('p', {}, 'Rea DM shows a pairing window. Press Allow there if it shows ', el('b', { className: 'check', textContent: p.check }), ', or type its 6-digit code here:')
      : el('p', { textContent: 'Type the 6-digit code shown in the Rea DM window.' });
    box.replaceChildren(lead, row, el('p', { className: 'hint', id: 'tries' }));
    drawTries(box, p);
    code.focus();
  } else if (state === 'unpaired') {
    delete box.dataset.request;
    row.append(
      button('Pair with the app', async () => {
        const r = await msg({ type: 'pairStart' });
        if (!r?.ok) note(r?.error || 'Could not start pairing');
      })
    );
    box.replaceChildren(el('p', { textContent: 'Rea DM only takes downloads from browsers you paired. Press the button, then allow it in the app.' }), row);
  } else if (state === 'appTooOld') {
    row.append(button('Get the update', () => chrome.tabs.create({ url: status.releases })));
    box.replaceChildren(el('p', { textContent: `Rea DM ${status.version || ''} is older than this extension (${status.extVersion}). Update the app.` }), row);
  } else if (state === 'extTooOld') {
    row.append(button('Open extensions page', () => chrome.tabs.create({ url: extensionsPageUrl() })));
    box.replaceChildren(el('p', { textContent: 'Rea DM needs a newer version of this extension. Reload or reinstall it from the app: Options → Browser capture → Open extension folder.' }), row);
  }
}

function drawTries(box, p) {
  const t = box.querySelector('#tries');
  if (t) t.textContent = p.triesLeft < 5 ? `${p.triesLeft} ${p.triesLeft === 1 ? 'try' : 'tries'} left` : '';
}

// ---------- diagnostics ----------

const ago = (t) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 1000))} s ago` : 'never');
function diagnostics() {
  const s = status || {};
  const p = s.pairing;
  return [
    `State: ${s.state || 'unknown'}`,
    `Extension: ${s.extVersion || ''}${s.bundledExtension ? ` (the app ships ${s.bundledExtension})` : ''}`,
    `App: ${s.version || 'not reached'} on port ${s.port || '?'}${s.state === 'ready' ? (s.legacyApp ? ' (older build — missing SSE/app controls)' : ' (full bridge)') : ''}`,
    `Browser: ${s.browser || navigator.userAgent}`,
    `Last answer from the app: ${ago(s.lastContact)}`,
    `Last error: ${s.lastError ? `${s.lastError.text}, ${ago(s.lastError.at)}` : 'none'}`,
    `Pairing: ${p ? `waiting, ${p.triesLeft} tries left, expires in ${Math.max(0, Math.round((p.expiresAt - Date.now()) / 1000))} s` : 'none waiting'}`,
  ].join('\n');
}

function drawSpark(samples = []) {
  const svg = $('spark');
  const pts = samples.slice(-40);
  if (pts.length < 2 || !pts.some(Boolean)) return svg.replaceChildren();
  const max = Math.max(...pts, 1);
  const step = 84 / (pts.length - 1);
  const xy = pts.map((v, i) => `${(i * step).toFixed(1)},${(26 - (v / max) * 22).toFixed(1)}`);
  svg.innerHTML = `<polygon points="0,28 ${xy.join(' ')} 84,28" fill="var(--accent)" opacity=".18"/><polyline points="${xy.join(' ')}" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linejoin="round"/>`;
}

// ---------- this page ----------

const selectedSubs = new Map(); // subtitle url -> label (checked to fuse with video download)

async function sendStream(item, btn, quality = '') {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Sending…';
  const subtitles =
    (!item || item.kind !== 'subtitle') && selectedSubs.size
      ? [...selectedSubs.entries()].map(([url, lbl]) => ({ url, label: lbl }))
      : [];
  const r = await msg({ type: 'sendMedia', tabId: tab.id, item, quality: quality || undefined, subtitles });
  if (r.ok) {
    flash(btn, 'Sent ✓');
    setTimeout(() => {
      btn.textContent = label;
      btn.disabled = false;
    }, 1200);
  } else {
    btn.textContent = label;
    btn.disabled = false;
    note(r.error);
  }
}

async function drawMedia() {
  let r = { ok: false, items: [] };
  if (tab) r = await msg({ type: 'mediaList', tabId: tab.id });
  const ready = status?.state === 'ready';
  // Best quality first, then the biggest file, then the newest; subtitles last.
  const items = (r.ok ? r.items : [])
    .slice()
    .sort((a, b) => (a.kind === 'subtitle') - (b.kind === 'subtitle') || qualityOf(b) - qualityOf(a) || (b.size || 0) - (a.size || 0) || b.at - a.at);
  const hasVideo = r.videoSite || items.some((x) => x.kind !== 'subtitle');
  $('pageVideo').textContent = r.isPlaylist ? 'Download playlist…' : r.videoSite ? 'Download this video' : 'Download the video on this page';
  $('clearMedia').hidden = items.length === 0;
  if (tab?.favIconUrl && /^https?:|^data:/.test(tab.favIconUrl)) {
    $('favicon').src = tab.favIconUrl;
    $('favicon').hidden = false;
  }
  $('media').replaceChildren(
    ...items.map((item) => {
      const q = qualityOf(item);
      const chipClass = item.kind === 'subtitle' ? 'chip sub' : `chip${q ? ' q' : ''}`;
      const chip = el('span', { className: chipClass, textContent: q ? `${q}p` : kindLabel(item) });
      const name = el('div', { className: 'name', title: item.url, textContent: shortName(item.url) });
      const kindMeta = item.kind === 'subtitle' ? 'subtitle' : item.kind === 'file' ? '' : 'stream';
      const drmMeta = item.drm ? 'DRM protected' : '';
      const meta = el('div', { className: 'meta', textContent: [q ? kindLabel(item) : '', sizeText(item.size), kindMeta, drmMeta].filter(Boolean).join(' · ') });
      const variantsBox = item.variants?.length
        ? el(
            'div',
            { className: 'variants' },
            ...item.variants.slice(0, 6).map((v) => {
              const vb = el('button', { className: 'vbtn', type: 'button', textContent: v.label, disabled: !ready });
              vb.addEventListener('click', () => sendStream({ kind: item.kind, url: v.url || item.url, referer: item.referer || '' }, vb, v.quality || ''));
              return vb;
            })
          )
        : null;
      const info = el('div', { style: 'min-width:0' }, name, meta, variantsBox);
      const icons = el('div', { className: 'icons' });
      if (item.kind === 'subtitle' && hasVideo) {
        const muxCb = el('input', { type: 'checkbox', title: 'Bundle & mux this subtitle with the video download', checked: selectedSubs.has(item.url) });
        muxCb.setAttribute('aria-label', `Bundle ${shortName(item.url)} with video`);
        muxCb.addEventListener('change', () => {
          if (muxCb.checked) selectedSubs.set(item.url, shortName(item.url));
          else selectedSubs.delete(item.url);
        });
        icons.append(muxCb);
      }
      const btn = el('button', { className: 'btn small', type: 'button', textContent: 'Download', disabled: !ready });
      btn.addEventListener('click', () => sendStream(item, btn));
      const copy = iconButton('copy', 'Copy address', async () => {
        await navigator.clipboard.writeText(item.url);
        copy.innerHTML = ICONS.ready;
        setTimeout(() => (copy.innerHTML = ICONS.copy), 1200);
      });
      icons.append(copy, btn);
      return el('li', { className: 'row' }, chip, info, icons);
    })
  );
  $('none').hidden = items.length > 0 || r.videoSite;
}

function drawSiteRule() {
  const host = hostOf(tab?.url || '');
  if (!host || !status) return;
  const rules = status.siteRules || [];
  const exact = rules.find((r) => r.site === host);
  const wild = exact || rules.filter((r) => r?.site && wildcardMatch(r.site, host)).sort((a, b) => b.site.replace(/\*/g, '').length - a.site.replace(/\*/g, '').length)[0];
  const rule = wild || {};
  $('ruleTitle').textContent = !exact && wild ? `When sending from ${host} (matches ${wild.site})` : `When sending from ${host}`;
  const qs = $('ruleQueue');
  qs.replaceChildren(el('option', { value: '', textContent: 'Start right away' }), ...(status.queues || []).map((q) => el('option', { value: q.id, textContent: `Add to “${q.name}”` })));
  qs.value = rule.queueId || '';
  $('ruleQuality').value = rule.quality || '';
  $('ruleConn').value = rule.maxConnections > 0 ? rule.maxConnections : '';
  $('ruleConc').value = rule.maxConcurrent > 0 ? rule.maxConcurrent : '';
  $('ruleExts').value = Array.isArray(rule.captureExts) ? rule.captureExts.join(' ') : '';
  const skipped = (status.skipSites || []).some((p) => wildcardMatch(p, host));
  $('skipSite').checked = skipped;
  $('skipLabel').textContent = `Never capture downloads from ${host}`;
}

async function saveSiteRule() {
  const host = hostOf(tab?.url || '');
  if (!host) return;
  const maxConnections = Math.max(0, Math.min(32, Math.floor(Number($('ruleConn').value) || 0)));
  const maxConcurrent = Math.max(0, Math.min(16, Math.floor(Number($('ruleConc').value) || 0)));
  const captureExts = $('ruleExts')
    .value.split(/[\s,]+/)
    .map((x) => x.trim().toLowerCase().replace(/^\.+/, '').replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  const r = await msg({
    type: 'siteRule',
    host,
    queueId: $('ruleQueue').value,
    quality: $('ruleQuality').value,
    maxConnections,
    maxConcurrent,
    captureExts,
  });
  if (r.ok) {
    status.siteRules = r.siteRules;
    note(`Saved for ${host}`, 'ok');
  } else note(r.error);
}

let skipUndoTimer = 0;
async function setSkip(host, skip) {
  const r = await msg({ type: 'skipSite', host, skip });
  if (!r.ok) {
    note(r.error || 'Could not update the site list');
    return false;
  }
  status.skipSites = r.captureSkipSites;
  drawSiteRule();
  drawSkipList();
  return true;
}

// ---------- downloads ----------

function matchesFilter(d) {
  if (dlFilter === 'all') return true;
  if (dlFilter === 'active') return d.status === 'downloading' || d.status === 'connecting';
  if (dlFilter === 'error') return d.status === 'error';
  if (dlFilter === 'done') return d.status === 'completed';
  return true;
}

// Diff-patch download rows in place so 150ms SSE updates never destroy DOM nodes,
// keeping CSS progress transitions smooth and preventing missed button clicks.
const dlRowNodes = new Map(); // id -> { li, nameEl, statusEl, barBox, barFill, icons, sig }

function buildDownloadRow(d) {
  const chip = el('span', { className: 'chip', textContent: kindLabel({ url: d.url, kind: d.kind === 'media' ? 'file' : d.kind, mime: '' }) });
  const barFill = el('i');
  const barBox = el('div', { className: 'bar' }, barFill);
  const statusEl = el('span');
  const csumSlot = el('span');
  const meta = el('div', { className: 'meta' }, statusEl, csumSlot);
  const nameEl = el('div', { className: 'name', title: d.filename, textContent: d.filename });
  const info = el('div', { style: 'min-width:0' }, nameEl, meta, barBox);
  const icons = el('div', { className: 'icons' });
  const li = el('li', { className: 'row' }, chip, info, icons);
  li.dataset.id = d.id;
  return { li, nameEl, statusEl, csumSlot, meta, barBox, barFill, icons, sig: '' };
}

function patchDownloadRow(row, d) {
  const pct = d.size > 0 ? Math.min(100, (d.downloaded / d.size) * 100) : 0;
  const running = d.status === 'downloading' || d.status === 'connecting';
  const eta = running && d.size > 0 && d.speed > 0 ? fmtEta(d.size - d.downloaded, d.speed) : '';
  const statusText =
    d.status === 'completed'
      ? `Done · ${sizeText(d.size)}`
      : d.status === 'error'
        ? d.error || 'Failed'
        : running
          ? [d.size > 0 ? `${pct.toFixed(0)}%` : sizeText(d.downloaded), d.speed ? `${sizeText(d.speed)}/s` : '', eta].filter(Boolean).join(' · ')
          : `Paused${d.size > 0 ? ` · ${pct.toFixed(0)}%` : ''}`;
  if (row.nameEl.textContent !== d.filename) {
    row.nameEl.textContent = d.filename;
    row.nameEl.title = d.filename;
  }
  if (row.statusEl.textContent !== statusText) {
    row.statusEl.textContent = statusText;
    row.meta.title = statusText;
  }
  const barCls = `bar${d.status === 'completed' ? ' done' : d.status === 'error' ? ' err' : ''}`;
  if (row.barBox.className !== barCls) row.barBox.className = barCls;
  const w = `${d.status === 'completed' ? 100 : pct}%`;
  if (row.barFill.style.width !== w) row.barFill.style.width = w;

  const csumKey = d.checksum?.status ? `${d.checksum.status}:${d.checksum.algorithm || ''}` : '';
  const actSig = `${d.status}|${!!d.needsRefresh}|${!!d.sourcePage}|${csumKey}`;
  if (row.sig !== actSig) {
    row.sig = actSig;
    if (d.checksum?.status === 'ok' || d.checksum?.status === 'match') {
      row.csumSlot.className = 'badge-ok';
      row.csumSlot.title = `${(d.checksum.algorithm || 'Checksum').toUpperCase()} verified`;
      row.csumSlot.textContent = '✓';
    } else if (d.checksum?.status === 'mismatch') {
      row.csumSlot.className = 'badge-bad';
      row.csumSlot.title = `${(d.checksum.algorithm || 'Checksum').toUpperCase()} mismatch!`;
      row.csumSlot.textContent = '!';
    } else {
      row.csumSlot.className = '';
      row.csumSlot.title = '';
      row.csumSlot.textContent = '';
    }
    const ctl = (action) => async () => {
      const r = await msg({ type: 'control', id: d.id, action });
      if (!r.ok) note(r.error);
    };
    const btns = [];
    if (d.needsRefresh) btns.push(iconButton('refresh', 'Get a fresh link from its page', () => msg({ type: 'refreshLink', id: d.id, page: d.sourcePage, filename: d.filename }).then((r) => (r.ok ? window.close() : note(r.error)))));
    if (running) btns.push(iconButton('pause', 'Pause', ctl('pause')));
    else if (d.status !== 'completed') btns.push(iconButton('play', d.status === 'error' ? 'Retry' : 'Resume', ctl('resume')));
    if (d.status === 'completed') btns.push(iconButton('open', 'Open file', ctl('open')));
    btns.push(iconButton('folder', 'Show in folder', ctl('folder')));
    if (d.sourcePage) btns.push(iconButton('page', 'Go to the page it came from', () => msg({ type: 'goToPage', page: d.sourcePage })));
    btns.push(iconButton('trash', 'Remove from list', ctl('remove')));
    row.icons.replaceChildren(...btns);
  }
}

function drawDownloads() {
  const allItems = snapshot?.items || [];
  const items = allItems.filter(matchesFilter);
  const active = snapshot?.stats?.active || 0;
  $('activeCount').hidden = !active;
  $('activeCount').textContent = active;
  $('noDownloads').hidden = items.length > 0 || status?.state !== 'ready';
  const list = $('downloads');
  const nextIds = new Set(items.map((d) => d.id));
  for (const [id, row] of dlRowNodes) {
    if (!nextIds.has(id)) {
      row.li.remove();
      dlRowNodes.delete(id);
    }
  }
  items.forEach((d, idx) => {
    let row = dlRowNodes.get(d.id);
    if (!row) {
      row = buildDownloadRow(d);
      dlRowNodes.set(d.id, row);
    }
    patchDownloadRow(row, d);
    const curAtIdx = list.children[idx];
    if (curAtIdx !== row.li) list.insertBefore(row.li, curAtIdx || null);
  });
}

function drawSkipList() {
  const sites = status?.skipSites || [];
  $('noSkips').hidden = sites.length > 0;
  $('skipList').replaceChildren(
    ...sites.map((s) => {
      const b = el('button', { className: 'btn ghost small', type: 'button', textContent: 'Remove' });
      b.setAttribute('aria-label', `Capture downloads from ${s} again`);
      b.addEventListener('click', () => setSkip(s, false));
      return el('li', {}, el('span', { textContent: s }), b);
    })
  );
}

// ---------- tabs and keyboard ----------

async function showTab(name, focus = false) {
  for (const t of TABS) {
    const on = t === name;
    $(`tab-${t}`).setAttribute('aria-selected', String(on));
    $(`tab-${t}`).tabIndex = on ? 0 : -1;
    $(`${t}-panel`).hidden = !on;
  }
  if (focus) $(`tab-${name}`).focus();
  const { scroll = {} } = await chrome.storage.local.get('scroll');
  $(`${name}-panel`).scrollTop = scroll[name] || 0;
  chrome.storage.local.set({ popupTab: name });
}

function keyboard() {
  document.querySelector('nav').addEventListener('keydown', (e) => {
    const i = TABS.findIndex((t) => $(`tab-${t}`).getAttribute('aria-selected') === 'true');
    if (e.key === 'ArrowRight') showTab(TABS[(i + 1) % TABS.length], true);
    if (e.key === 'ArrowLeft') showTab(TABS[(i + TABS.length - 1) % TABS.length], true);
  });
  // Up and down move between rows of a list; Enter presses the row's main button.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return window.close();
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const li = document.activeElement?.closest?.('li.row');
    const panel = document.querySelector('section:not([hidden])');
    const rows = [...panel.querySelectorAll('li.row')];
    if (!rows.length) return;
    e.preventDefault();
    const at = rows.indexOf(li);
    const next = rows[Math.max(0, Math.min(rows.length - 1, at < 0 ? 0 : at + (e.key === 'ArrowDown' ? 1 : -1)))];
    (next.querySelector('button.btn') || next.querySelector('button'))?.focus();
  });
  // Remember where each list was scrolled.
  for (const t of TABS) {
    let timer = 0;
    $(`${t}-panel`).addEventListener('scroll', (e) => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const { scroll = {} } = await chrome.storage.local.get('scroll');
        scroll[t] = e.target.scrollTop;
        chrome.storage.local.set({ scroll });
      }, 150);
    });
  }
}

// ---------- startup ----------

async function refresh() {
  const extVersion = chrome.runtime?.getManifest?.()?.version || '';
  status = { state: 'checking', extVersion };
  drawState();
  try {
    const r = await msg({ type: 'status' });
    if (r?.ok) {
      status = r;
    } else {
      status = { state: 'offline', extVersion, lastError: { text: r?.error || 'Could not reach background worker', at: Date.now() } };
      if (r?.error) note(r.error);
    }
    drawState();
    drawSiteRule();
    drawSkipList();
    drawMedia();
    drawDownloads();
    $('pairInfo').textContent = status.state === 'ready' ? `Paired with Rea DM ${status.version}. Remove the pairing in the app: Options → Browser capture.` : 'Not paired.';
  } catch (err) {
    status = { state: 'offline', extVersion, lastError: { text: err?.message || String(err), at: Date.now() } };
    try {
      drawState();
    } catch {} // best-effort render after error
    note(`Popup error: ${err?.message || String(err)}`);
  }
}

(async () => {
  try {
    [tab] = (await chrome.tabs.query({ active: true, currentWindow: true })) || [];
    // When opened as a tab ("Open Rea DM in a tab"), target the most recent web tab instead of popup.html itself.
    if (tab && !/^https?:/i.test(tab.url || '')) {
      const allTabs = (await chrome.tabs.query({ currentWindow: true })) || [];
      const web = allTabs.filter((t) => /^https?:/i.test(t.url || '')).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      if (web) tab = web;
    }
    $('openApp').innerHTML = ICONS.open;
    $('openApp').addEventListener('click', () => msg({ type: 'appAction', action: 'focus' }).then((r) => (r.ok ? window.close() : note(r.error))));

  const p = await chrome.storage.local.get({
    enabled: true,
    port: 47831,
    ask: false,
    autoLaunch: true,
    useLogins: false,
    completeToast: false,
    incognitoAsk: true,
    autoGentleMedia: false,
    autoGentleKB: 512,
    badgeMode: 'auto',
    videoBtnPos: 'top-right',
    loginAllowSites: [],
    popupTab: 'page',
  });
  for (const k of ['enabled', 'ask', 'autoLaunch', 'completeToast', 'incognitoAsk', 'autoGentleMedia', 'useLogins']) {
    $(k).checked = p[k];
    $(k).addEventListener('change', (e) => {
      chrome.storage.local.set({ [k]: e.target.checked });
      if (k === 'useLogins') drawAuthStatus();
    });
  }
  $('autoGentleKB').value = String(p.autoGentleKB || 512);
  $('autoGentleKB').addEventListener('change', (e) => chrome.storage.local.set({ autoGentleKB: Number(e.target.value) || 512 }));
  $('exportProfiles').addEventListener('click', async () => {
    const r = await msg({ type: 'exportProfiles' });
    if (!r.ok) return note(r.error);
    const blob = new Blob([JSON.stringify({ version: 1, exportedAt: r.exportedAt || Date.now(), profiles: r.profiles || [] }, null, 2)], { type: 'application/json' });
    const u = URL.createObjectURL(blob);
    const a = el('a', { href: u, download: 'rea-site-profiles.json' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 2000);
    note(`Exported ${(r.profiles || []).length} site profile(s)`, 'ok');
  });
  $('importProfiles').addEventListener('click', () => $('importProfilesFile').click());
  $('importProfilesFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const profiles = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.profiles) ? parsed.profiles : null;
      if (!profiles) throw new Error('Expected a JSON array or { profiles: [...] }');
      const r = await msg({ type: 'importProfiles', profiles });
      if (!r.ok) return note(r.error);
      note(`Imported ${r.count} site profile(s)`, 'ok');
      refresh();
    } catch (err) {
      note(err.message || 'Invalid JSON file');
    }
  });
  $('badgeMode').value = p.badgeMode || 'auto';
  $('badgeMode').addEventListener('change', (e) => chrome.storage.local.set({ badgeMode: e.target.value }));
  $('videoBtnPos').value = p.videoBtnPos || 'top-right';
  $('videoBtnPos').addEventListener('change', (e) => chrome.storage.local.set({ videoBtnPos: e.target.value }));
  $('loginAllowSites').value = Array.isArray(p.loginAllowSites) ? p.loginAllowSites.join(' ') : '';
  $('loginAllowSites').addEventListener('change', (e) => {
    const list = e.target.value
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    chrome.storage.local.set({ loginAllowSites: list });
    note(list.length ? `Sign-in allowlist saved (${list.length})` : 'Sign-ins allowed on all sites', 'ok');
  });
  $('clearAuth').addEventListener('click', async () => {
    const r = await msg({ type: 'clearAuth' });
    if (r.ok && status) {
      status.authCount = 0;
      drawAuthStatus();
      note('Cleared cached site sign-ins', 'ok');
    }
  });
  $('resetVideoBtn').addEventListener('click', async () => {
    await chrome.storage.local.set({ videoBtnSkipSites: [] });
    if (status) status.videoBtnSkipSites = [];
    drawVideoBtnReset();
    note('Video button re-enabled on all sites', 'ok');
  });
  $('port').value = p.port;
  $('port').addEventListener('change', async (e) => {
    await chrome.storage.local.set({ port: +e.target.value || 47831 });
    refresh();
  });
  $('detect').addEventListener('click', async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Looking…';
    const r = await msg({ type: 'detectPort' });
    if (r.port) $('port').value = r.port;
    e.target.textContent = 'Find the app';
    flash(e.target, r.port ? `Found on ${r.port}` : 'Not found', !!r.port);
    refresh();
  });

  // Quick-add URL bar
  $('quickForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('quickUrl').value.trim();
    if (!url) return;
    const btn = $('quickSend');
    btn.disabled = true;
    const r = await msg({ type: 'quickAdd', url });
    if (r.ok) {
      $('quickUrl').value = '';
      flash(btn, 'Sent ✓');
    } else {
      btn.disabled = false;
      note(r.error);
    }
  });

  // Snooze & per-tab pause
  const snooze = async (minutes) => {
    const r = await msg({ type: 'setSnooze', minutes });
    if (r.ok && status) {
      status.snoozeUntil = r.snoozeUntil;
      drawSnooze();
    } else if (!r.ok) note(r.error);
  };
  $('snooze15').addEventListener('click', () => snooze(15));
  $('snooze60').addEventListener('click', () => snooze(60));
  $('snoozeResume').addEventListener('click', () => snooze(0));
  $('pauseTab').addEventListener('click', async () => {
    if (!tab) return;
    const r = await msg({ type: 'toggleTabPause', tabId: tab.id });
    if (r.ok && status) {
      status.pausedTabs = r.pausedTabs;
      drawSnooze();
    } else if (!r.ok) note(r.error);
  });

  for (const t of TABS) $(`tab-${t}`).addEventListener('click', () => showTab(t));
  $('pageVideo').addEventListener('click', (e) => sendStream(null, e.target));
  $('clearMedia').addEventListener('click', async () => {
    if (!tab) return;
    await msg({ type: 'clearTabMedia', tabId: tab.id });
    drawMedia();
  });
  $('pick').addEventListener('click', async (e) => {
    e.target.disabled = true;
    const r = await msg({ type: 'pickLinks', tabId: tab.id });
    if (r.ok) window.close();
    else {
      note(r.error);
      e.target.disabled = false;
    }
  });
  $('grabTabs').addEventListener('click', async (e) => {
    e.target.disabled = true;
    const r = await msg({ type: 'grabWindowTabs' });
    if (r.ok) {
      flash(e.target, 'Sent ✓');
      setTimeout(() => window.close(), 700);
    } else {
      note(r.error);
      e.target.disabled = false;
    }
  });

  // Downloads tab controls & filters
  $('pauseAll').addEventListener('click', async () => {
    const r = await msg({ type: 'appAction', action: 'pauseAll' });
    if (!r.ok) note(r.error);
  });
  $('resumeAll').addEventListener('click', async () => {
    const r = await msg({ type: 'appAction', action: 'resumeAll' });
    if (!r.ok) note(r.error);
  });
  $('gentleMode').addEventListener('change', async (e) => {
    const val = e.target.value;
    const [limitKB, durationMin] = val === '0' ? [0, 0] : val.split(':').map(Number);
    const r = await msg({ type: 'appAction', action: 'throttle', limitKB, durationMin });
    if (r.ok) {
      if (status) status.throttle = r.throttle;
      drawThrottle();
      note(limitKB ? `Gentle mode: ${limitKB >= 1024 ? `${limitKB / 1024} MB/s` : `${limitKB} KB/s`} for ${durationMin}m` : 'Speed limit cleared', 'ok');
    } else note(r.error);
  });
  for (const pill of $('dlFilters').querySelectorAll('.pill')) {
    pill.addEventListener('click', () => {
      dlFilter = pill.dataset.filter;
      for (const b of $('dlFilters').querySelectorAll('.pill')) b.setAttribute('aria-pressed', String(b === pill));
      drawDownloads();
    });
  }

  $('ruleQueue').addEventListener('change', saveSiteRule);
  $('ruleQuality').addEventListener('change', saveSiteRule);
  $('ruleConn').addEventListener('change', saveSiteRule);
  $('ruleConc').addEventListener('change', saveSiteRule);
  $('ruleExts').addEventListener('change', saveSiteRule);
  $('skipSite').addEventListener('change', async (e) => {
    const host = hostOf(tab?.url || '');
    if (!host) return;
    const skip = e.target.checked;
    e.target.disabled = true;
    const ok = await setSkip(host, skip);
    e.target.disabled = false;
    if (!ok) return void (e.target.checked = !skip);
    // A misclick is easy to take back.
    $('skipUndoText').textContent = skip ? `Downloads from ${host} now stay in the browser.` : `Rea DM captures ${host} again.`;
    $('skipUndo').hidden = false;
    clearTimeout(skipUndoTimer);
    skipUndoTimer = setTimeout(() => ($('skipUndo').hidden = true), 6000);
    $('skipUndoBtn').onclick = async () => {
      $('skipUndo').hidden = true;
      await setSkip(host, !skip);
    };
  });
  chrome.commands?.getAll?.().then((cmds) => {
    const named = cmds.filter((c) => c.shortcut && c.name !== '_execute_action');
    $('commands').textContent = named.length ? named.map((c) => `${c.shortcut}: ${c.description}`).join(' · ') : 'No keyboard shortcuts assigned yet.';
  });
  $('openShortcuts').addEventListener('click', () => msg({ type: 'openShortcuts' }));
  keyboard();
  $('noteClose').addEventListener('click', dismissNote);
  $('copyDiag').addEventListener('click', async (e) => {
    await navigator.clipboard.writeText(diagnostics());
    flash(e.target, 'Copied ✓');
  });
  showTab(TABS.includes(p.popupTab) ? p.popupTab : 'page');

    // Live progress pushed by the background worker while this popup is open.
    connect();
    refresh();
  } catch (err) {
    setStatus('Extension error', err?.message || String(err));
    note(`Startup error: ${err?.message || String(err)}`);
  }
})();

/** Follow the worker with exponential backoff. Chrome may stop it; connecting again wakes it. */
let reconnectMs = 500;
function connect() {
  if (!chrome.runtime?.id) return;
  let port;
  try {
    port = chrome.runtime.connect({ name: 'popup' });
  } catch {
    return; // extension context invalidated
  }
  port.onDisconnect.addListener(() => {
    if (!chrome.runtime?.id) return;
    const wait = reconnectMs;
    reconnectMs = Math.min(8000, reconnectMs * 2);
    setTimeout(connect, wait);
  });
  port.onMessage.addListener((m) => {
    reconnectMs = 500;
    if (m.type === 'state') {
      // The worker owns the state: draw what it says. Becoming ready needs
      // the details only a full status has (queues, site rules).
      const was = status?.state;
      status = { ...status, ...m.conn };
      if (was && was !== 'checking' && was !== 'ready' && m.conn.state === 'ready') return void refresh();
      drawState();
      return;
    }
    if (m.type === 'media') {
      if (m.tabId === tab?.id) drawMedia();
      return;
    }
    if (m.type === 'profiles') {
      refresh();
      return;
    }
    if (m.type !== 'downloads') return;
    snapshot = m.snapshot;
    drawSpark(m.samples);
    drawDownloads();
    // Patch only live status text & speed instead of rebuilding the whole state/fix/diagnostics DOM on every 150ms tick.
    if (status?.state === 'ready') {
      const { active = 0, speed = 0 } = snapshot?.stats || {};
      const detail = active ? `${active} active · ${speed ? `${sizeText(speed)}/s` : 'starting…'}` : 'Connected to Rea DM';
      if ($('stateSub').textContent !== detail) $('stateSub').textContent = detail;
    }
  });
}
