'use strict';

// "Pick links to download": an in-page list of the page's links with filters,
// so only the chosen ones go to Rea DM. Injected on demand by background.js.
(() => {
  const MAX = 10000; // the same cap the app's list import has
  const SHOWN = 500; // rows drawn at once; the filter narrows the rest
  const CONFIRM_OVER = 1000;
  const args = window.__reaDmPickerArgs || {};
  document.querySelector('rea-dm-picker')?.remove();

  // ---------- collect ----------
  const sel = window.getSelection();
  const inSel = (el) => !args.selectionOnly || (sel && sel.rangeCount && sel.containsNode(el, true));
  const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp', 'svg']);
  const seen = new Map(); // url -> entry
  const links = [];
  let capped = false;

  const absUrl = (raw) => {
    try {
      return new URL(raw, document.baseURI).href;
    } catch {
      return '';
    }
  };

  const bestFromSrcset = (srcset) => {
    if (!srcset) return '';
    let bestUrl = '';
    let bestScore = -1;
    for (const part of srcset.split(',')) {
      const m = /^\s*(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?/i.exec(part);
      if (!m) continue;
      const url = absUrl(m[1]);
      if (!/^https?:/i.test(url)) continue;
      const val = m[2] ? parseFloat(m[2]) : 1;
      const score = m[3]?.toLowerCase() === 'w' ? val : val * 1000;
      if (score >= bestScore) {
        bestScore = score;
        bestUrl = url;
      }
    }
    return bestUrl;
  };

  const add = (url, text, meta = {}) => {
    if (!/^https?:/i.test(url)) return;
    const prev = seen.get(url);
    if (prev) {
      if (meta.w && meta.w > prev.w) prev.w = meta.w;
      if (meta.h && meta.h > prev.h) prev.h = meta.h;
      if (meta.isImg) prev.isImg = true;
      if (meta.thumb && !prev.thumb) prev.thumb = meta.thumb;
      return;
    }
    if (links.length >= MAX) return void (capped = true);
    let ext = '';
    try {
      ext = (/\.([a-z0-9]{1,5})$/i.exec(new URL(url).pathname)?.[1] || '').toLowerCase();
    } catch {} // not a URL: no type
    const entry = {
      url,
      text: (text || '').trim().replace(/\s+/g, ' ').slice(0, 200),
      ext,
      isImg: !!(meta.isImg || IMG_EXT.has(ext)),
      w: meta.w || 0,
      h: meta.h || 0,
      thumb: meta.thumb || (IMG_EXT.has(ext) ? url : ''),
      on: false,
    };
    seen.set(url, entry);
    links.push(entry);
  };

  // Include sniffed media streams on this tab plus open Shadow DOM links/images.
  for (const s of Array.isArray(args.streams) ? args.streams : []) {
    if (s?.url) add(s.url, `${(s.kind || 'stream').toUpperCase()} stream`);
  }
  const collectRoot = (root, depth = 0) => {
    if (!root || depth > 3 || typeof root.querySelectorAll !== 'function') return;
    for (const a of root.querySelectorAll('a[href]')) if (inSel(a)) add(a.href, a.textContent || a.title);
    for (const m of root.querySelectorAll('video[src], audio[src], source[src]')) if (inSel(m)) add(m.currentSrc || m.src, m.alt || m.title);
    for (const img of root.querySelectorAll('img')) {
      if (!inSel(img)) continue;
      const thumb = img.currentSrc || img.src || '';
      const dataSrc = absUrl(img.getAttribute('data-original') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || '');
      const srcsetBest = bestFromSrcset(img.getAttribute('srcset') || img.getAttribute('data-srcset') || '');
      const wrapA = img.closest('a[href]');
      const wrapHref = wrapA && /^https?:/i.test(wrapA.href) ? wrapA.href : '';
      let wrapIsImg = false;
      try {
        const we = (/\.([a-z0-9]{1,5})$/i.exec(new URL(wrapHref).pathname)?.[1] || '').toLowerCase();
        wrapIsImg = IMG_EXT.has(we);
      } catch {} // parent link is not a direct image URL
      const full = (wrapIsImg ? wrapHref : '') || srcsetBest || dataSrc || thumb;
      if (!/^https?:/i.test(full)) continue;
      add(full, img.alt || img.title, { isImg: true, w: img.naturalWidth || 0, h: img.naturalHeight || 0, thumb: /^https?:/i.test(thumb) ? thumb : full });
    }
    if (depth < 3) {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) collectRoot(el.shadowRoot, depth + 1);
      }
    }
  };
  collectRoot(document, 0);

  // Files are what people usually want: preselect links that have a file type other than pages.
  const PAGE = new Set(['', 'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'cgi', 'shtml']);
  for (const l of links) l.on = !PAGE.has(l.ext);
  const hasImages = links.some((l) => l.isImg);
  const queues = Array.isArray(args.queues) ? args.queues : [];

  // ---------- build ----------
  const host = document.createElement('rea-dm-picker');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { color-scheme: light dark; }
      .back { position: fixed; inset: 0; background: rgba(8,10,14,.55); display: grid; place-items: center; font: 13px/1.4 "Segoe UI", system-ui, sans-serif; }
      .panel { width: min(820px, 95vw); height: min(660px, 90vh); display: grid; grid-template-rows: auto auto 1fr auto; background: #14161b; color: #e4e7ee; border: 1px solid #2c313d; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,.5); overflow: hidden; }
      header, .bar, footer { padding: 10px 14px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      header { justify-content: space-between; border-bottom: 1px solid #2c313d; }
      h1 { font-size: 15px; margin: 0; }
      .muted { color: #8b93a5; font-size: 12px; }
      input[type=search], select { padding: 6px 9px; border-radius: 7px; border: 1px solid #2c313d; background: #0f1115; color: inherit; font: inherit; }
      input[type=search] { flex: 1 1 220px; min-width: 0; }
      .chips { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
      .chip { padding: 4px 9px; border-radius: 999px; border: 1px solid #2c313d; background: transparent; color: inherit; cursor: pointer; font: 600 11px/1.4 inherit; font-family: inherit; text-transform: uppercase; }
      .chip[aria-pressed=true] { background: #2f80ed; border-color: #2f80ed; color: #fff; }
      .view-toggle { display: flex; gap: 4px; }
      ul { list-style: none; margin: 0; padding: 6px; overflow-y: auto; border-top: 1px solid #2c313d; border-bottom: 1px solid #2c313d; }
      ul.gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; align-content: start; padding: 10px; }
      li label { display: grid; grid-template-columns: 18px 46px minmax(0, 1fr); gap: 8px; align-items: center; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
      li label:hover { background: #1d2029; }
      ul.gallery li label { display: flex; flex-direction: column; gap: 5px; padding: 6px; border: 1px solid #2c313d; border-radius: 8px; position: relative; background: #0f1115; }
      ul.gallery li label.on { border-color: #2f80ed; box-shadow: 0 0 0 1px #2f80ed; }
      ul.gallery .thumb { width: 100%; height: 104px; object-fit: cover; border-radius: 5px; background: #1b1e25; }
      ul.gallery input[type=checkbox] { position: absolute; top: 10px; left: 10px; width: 16px; height: 16px; accent-color: #2f80ed; }
      ul.gallery .meta { display: flex; justify-content: space-between; gap: 4px; width: 100%; font-size: 11px; }
      ul.gallery .meta .t { flex: 1; }
      ul.gallery .dim { color: #8b93a5; font-size: 10px; flex: none; }
      .ext { font: 700 10px/1 inherit; font-family: inherit; text-align: center; padding: 3px 0; border-radius: 4px; background: #222631; color: #9cc3ff; text-transform: uppercase; }
      .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .u { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #8b93a5; font-size: 11px; }
      .more { padding: 10px; text-align: center; grid-column: 1 / -1; }
      footer { justify-content: space-between; }
      button.b { padding: 7px 12px; border: 0; border-radius: 7px; background: #222631; color: inherit; cursor: pointer; font: inherit; }
      button.primary { background: #2f80ed; color: #fff; font-weight: 600; }
      button.warn { background: #d99a00; color: #111; }
      button:disabled { opacity: .5; cursor: default; }
      button:focus-visible, input:focus-visible, select:focus-visible, .chip:focus-visible { outline: 2px solid #9cc3ff; outline-offset: 2px; }
      .empty { padding: 40px 10px; text-align: center; color: #8b93a5; grid-column: 1 / -1; }
      [hidden] { display: none !important; }
      @media (prefers-color-scheme: light) {
        .panel { background: #fff; color: #1d2230; border-color: #dfe3ea; }
        header, ul { border-color: #dfe3ea; }
        input[type=search], select { background: #f6f8fb; border-color: #dfe3ea; }
        .chip { border-color: #dfe3ea; }
        li label:hover { background: #f1f4f9; }
        ul.gallery li label { background: #f6f8fb; border-color: #dfe3ea; }
        ul.gallery .thumb { background: #e8edf5; }
        .ext, button.b:not(.primary):not(.warn) { background: #eef2f8; }
        .ext { color: #1f5fbf; }
      }
    </style>
    <div class="back" part="back">
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="ttl">
        <header>
          <div style="display:flex;gap:10px;align-items:center">
            <h1 id="ttl">Pick links to download</h1>
            <span class="muted" id="total"></span>
          </div>
          <div class="view-toggle" id="viewWrap" hidden>
            <select id="minW" title="Minimum image width" hidden>
              <option value="0">Any size</option>
              <option value="400">&ge; 400px</option>
              <option value="800">&ge; 800px</option>
            </select>
            <button type="button" class="chip" id="viewList" aria-pressed="true">List</button>
            <button type="button" class="chip" id="viewGallery" aria-pressed="false">Gallery</button>
          </div>
        </header>
        <div class="bar">
          <input type="search" id="q" placeholder="Filter (-exclude, *wildcard*, /regex/)" aria-label="Filter links" />
          <div class="chips" id="chips" aria-label="File types"></div>
        </div>
        <ul id="list"></ul>
        <footer>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="b" id="all">Select shown</button>
            <button class="b" id="none">Clear shown</button>
            <button class="b" id="invert">Invert</button>
            <button class="b" id="copyUrls" title="Copy selected URLs to clipboard">Copy URLs</button>
          </div>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <span class="muted" id="count"></span>
            <select id="mode" aria-label="Send mode">
              <option value="review">Review in app</option>
              <option value="queue">Add to queue</option>
              <option value="start">Start now</option>
            </select>
            <select id="queue" aria-label="Target queue" hidden></select>
            <button class="b" id="cancel">Cancel</button>
            <button class="b primary" id="send"></button>
          </div>
        </footer>
      </div>
    </div>`;
  const $ = (id) => root.getElementById(id);
  const types = new Map();
  for (const l of links) types.set(l.ext || 'page', (types.get(l.ext || 'page') || 0) + 1);
  const chosenTypes = new Set();
  let query = '';
  let viewMode = 'list';
  let minWidth = 0;
  let lastClickedIdx = -1;
  let confirmArmed = false;

  if (hasImages) $('viewWrap').hidden = false;
  if (queues.length) {
    for (const q of queues) {
      const opt = document.createElement('option');
      opt.value = q.id;
      opt.textContent = q.name;
      $('queue').append(opt);
    }
  }

  function syncModeUi() {
    $('queue').hidden = $('mode').value === 'review' || !queues.length;
    count();
  }
  $('mode').addEventListener('change', syncModeUi);

  const typeOf = (l) => l.ext || 'page';

  function compileFilter(raw) {
    const s = raw.trim();
    if (!s) return null;
    const rx = /^\/(.+)\/([gimsuy]*)$/.exec(s);
    if (rx) {
      try {
        const re = new RegExp(rx[1], rx[2].includes('i') ? rx[2] : rx[2] + 'i');
        return (hay) => re.test(hay);
      } catch {
        return () => false;
      }
    }
    const tokens = s.split(/\s+/).filter(Boolean);
    const checks = tokens.map((tok) => {
      const neg = tok.startsWith('-') && tok.length > 1;
      const body = (neg ? tok.slice(1) : tok).toLowerCase();
      let test;
      if (body.includes('*')) {
        const re = new RegExp(body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i');
        test = (hay) => re.test(hay);
      } else {
        test = (hay) => hay.includes(body);
      }
      return (hay) => (neg ? !test(hay) : test(hay));
    });
    return (hay) => checks.every((fn) => fn(hay));
  }

  const visible = () => {
    const match = compileFilter(query);
    return links.filter((l) => {
      if (viewMode === 'gallery') {
        if (!l.isImg) return false;
        if (minWidth > 0 && l.w > 0 && l.w < minWidth) return false;
      }
      if (chosenTypes.size && !chosenTypes.has(typeOf(l))) return false;
      if (match) {
        const hay = `${l.url} ${l.text}`.toLowerCase();
        if (!match(hay)) return false;
      }
      return true;
    });
  };

  $('chips').append(
    ...[...types.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([t, n]) => {
        const b = document.createElement('button');
        b.className = 'chip';
        b.type = 'button';
        b.setAttribute('aria-pressed', 'false');
        b.textContent = `${t} ${n}`;
        b.addEventListener('click', () => {
          if (chosenTypes.has(t)) chosenTypes.delete(t);
          else chosenTypes.add(t);
          b.setAttribute('aria-pressed', String(chosenTypes.has(t)));
          lastClickedIdx = -1;
          draw();
        });
        return b;
      })
  );

  function count() {
    const n = links.filter((l) => l.on).length;
    $('count').textContent = `${n.toLocaleString()} selected`;
    confirmArmed = false;
    $('send').className = 'b primary';
    const mode = $('mode').value;
    const verb = mode === 'start' ? 'Start' : mode === 'queue' ? 'Queue' : 'Send';
    $('send').textContent = n ? `${verb} ${n.toLocaleString()}` : `${verb} to Rea DM`;
    $('send').disabled = !n;
  }

  function onToggleItem(shownList, idx, checked, shiftKey) {
    if (shiftKey && lastClickedIdx >= 0 && lastClickedIdx < shownList.length) {
      const a = Math.min(lastClickedIdx, idx);
      const b = Math.max(lastClickedIdx, idx);
      const rows = $('list').children;
      for (let i = a; i <= b; i++) {
        shownList[i].on = checked;
        const rowEl = rows[i];
        const cb = rowEl?.querySelector('input[type=checkbox]');
        if (cb) cb.checked = checked;
        if (viewMode === 'gallery') rowEl?.querySelector('label')?.classList.toggle('on', checked);
      }
      lastClickedIdx = idx;
      count();
      return;
    }
    shownList[idx].on = checked;
    lastClickedIdx = idx;
    count();
  }

  function draw() {
    const v = visible();
    $('total').textContent = `${links.length.toLocaleString()} links${capped ? ` (first ${MAX.toLocaleString()} only)` : ''}`;
    const list = $('list');
    list.classList.toggle('gallery', viewMode === 'gallery');
    if (!links.length) {
      list.innerHTML = '<li class="empty">No links on this page' + (args.selectionOnly ? ' selection' : '') + '.</li>';
    } else if (!v.length) {
      list.innerHTML = '<li class="empty">Nothing matches the filter.</li>';
    } else {
      const slice = v.slice(0, SHOWN);
      list.replaceChildren(
        ...slice.map((l, idx) => {
          const li = document.createElement('li');
          const label = document.createElement('label');
          if (viewMode === 'gallery' && l.on) label.classList.add('on');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = l.on;
          cb.addEventListener('click', (e) => {
            onToggleItem(slice, idx, cb.checked, e.shiftKey);
            if (viewMode === 'gallery') label.classList.toggle('on', l.on);
          });
          const title = l.text || decodeURIComponentSafe(l.url.split('/').pop() || l.url);
          if (viewMode === 'gallery') {
            const img = document.createElement('img');
            img.className = 'thumb';
            img.loading = 'lazy';
            img.src = l.thumb || l.url;
            img.alt = title;
            const meta = document.createElement('div');
            meta.className = 'meta';
            const t = document.createElement('span');
            t.className = 't';
            t.textContent = title;
            const dim = document.createElement('span');
            dim.className = 'dim';
            dim.textContent = l.w && l.h ? `${l.w}×${l.h}` : typeOf(l).toUpperCase();
            meta.append(t, dim);
            label.append(cb, img, meta);
          } else {
            const ext = document.createElement('span');
            ext.className = 'ext';
            ext.textContent = typeOf(l).slice(0, 5);
            const txt = document.createElement('div');
            txt.style.minWidth = '0';
            const t = document.createElement('div');
            t.className = 't';
            t.textContent = title;
            const u = document.createElement('div');
            u.className = 'u';
            u.textContent = l.url;
            txt.append(t, u);
            label.append(cb, ext, txt);
          }
          li.append(label);
          return li;
        }),
        ...(v.length > SHOWN ? [Object.assign(document.createElement('li'), { className: 'more muted', textContent: `${(v.length - SHOWN).toLocaleString()} more match. “Select shown” includes them too; filter to narrow the list.` })] : [])
      );
    }
    count();
  }

  function decodeURIComponentSafe(s) {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  }

  const close = () => {
    host.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  function onKey(e) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  }
  document.addEventListener('keydown', onKey, true);
  let filterTimer = 0;
  $('q').addEventListener('input', (e) => {
    query = e.target.value;
    lastClickedIdx = -1;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(draw, 100);
  });
  $('viewList').addEventListener('click', () => {
    viewMode = 'list';
    $('viewList').setAttribute('aria-pressed', 'true');
    $('viewGallery').setAttribute('aria-pressed', 'false');
    $('minW').hidden = true;
    lastClickedIdx = -1;
    draw();
  });
  $('viewGallery').addEventListener('click', () => {
    viewMode = 'gallery';
    $('viewList').setAttribute('aria-pressed', 'false');
    $('viewGallery').setAttribute('aria-pressed', 'true');
    $('minW').hidden = false;
    lastClickedIdx = -1;
    draw();
  });
  $('minW').addEventListener('change', (e) => {
    minWidth = Number(e.target.value) || 0;
    lastClickedIdx = -1;
    draw();
  });
  $('all').addEventListener('click', () => (visible().forEach((l) => (l.on = true)), draw()));
  $('none').addEventListener('click', () => (visible().forEach((l) => (l.on = false)), draw()));
  $('invert').addEventListener('click', () => (visible().forEach((l) => (l.on = !l.on)), draw()));
  $('copyUrls').addEventListener('click', async () => {
    const urls = links.filter((l) => l.on).map((l) => l.url);
    if (!urls.length) return;
    try {
      await navigator.clipboard.writeText(urls.join('\n'));
      const b = $('copyUrls');
      b.textContent = `Copied ${urls.length} ✓`;
      setTimeout(() => (b.textContent = 'Copy URLs'), 1500);
    } catch {} // clipboard blocked on insecure origin
  });
  $('cancel').addEventListener('click', close);
  root.querySelector('.back').addEventListener('click', (e) => e.target === e.currentTarget && close());
  $('send').addEventListener('click', () => {
    const picked = links.filter((l) => l.on).map(({ url, text }) => ({ url, text }));
    // Thousands of links is usually a mistake: ask once more.
    if (picked.length > CONFIRM_OVER && !confirmArmed) {
      confirmArmed = true;
      $('send').className = 'b warn';
      $('send').textContent = `Really send ${picked.length.toLocaleString()}? Click again`;
      return;
    }
    const mode = $('mode').value;
    const direct = mode === 'queue' || mode === 'start';
    const startNow = mode === 'start';
    const queueId = direct ? $('queue').value || '' : '';
    $('send').disabled = true;
    $('send').textContent = 'Sending…';
    chrome.runtime.sendMessage({ type: 'pickedLinks', links: picked, queueId, direct, startNow }, (r) => {
      if (chrome.runtime.lastError || !r?.ok) {
        $('send').disabled = false;
        $('send').textContent = 'Try again';
        $('count').textContent = r?.error || 'Rea DM did not answer';
        return;
      }
      close();
    });
  });

  syncModeUi();
  draw();
  document.documentElement.appendChild(host);
  $('q').focus();
})();
