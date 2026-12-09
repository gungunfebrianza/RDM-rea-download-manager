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
  const seen = new Set();
  const links = [];
  let capped = false;
  const add = (url, text) => {
    if (!/^https?:/i.test(url) || seen.has(url)) return;
    if (links.length >= MAX) return void (capped = true);
    seen.add(url);
    let ext = '';
    try {
      ext = (/\.([a-z0-9]{1,5})$/i.exec(new URL(url).pathname)?.[1] || '').toLowerCase();
    } catch {} // not a URL: no type
    links.push({ url, text: (text || '').trim().replace(/\s+/g, ' ').slice(0, 200), ext, on: false });
  };
  for (const a of document.querySelectorAll('a[href]')) if (inSel(a)) add(a.href, a.textContent || a.title);
  for (const m of document.querySelectorAll('video[src], audio[src], source[src], img[src]')) if (inSel(m)) add(m.currentSrc || m.src, m.alt || m.title);

  // Files are what people usually want: preselect links that have a file type other than pages.
  const PAGE = new Set(['', 'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'cgi', 'shtml']);
  for (const l of links) l.on = !PAGE.has(l.ext);

  // ---------- build ----------
  const host = document.createElement('rea-dm-picker');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { color-scheme: light dark; }
      .back { position: fixed; inset: 0; background: rgba(8,10,14,.55); display: grid; place-items: center; font: 13px/1.4 "Segoe UI", system-ui, sans-serif; }
      .panel { width: min(760px, 94vw); height: min(640px, 88vh); display: grid; grid-template-rows: auto auto 1fr auto; background: #14161b; color: #e4e7ee; border: 1px solid #2c313d; border-radius: 12px; box-shadow: 0 20px 60px rgba(0,0,0,.5); overflow: hidden; }
      header, .bar, footer { padding: 12px 14px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      header { justify-content: space-between; border-bottom: 1px solid #2c313d; }
      h1 { font-size: 15px; margin: 0; }
      .muted { color: #8b93a5; font-size: 12px; }
      input[type=search] { flex: 1 1 220px; min-width: 0; padding: 7px 9px; border-radius: 7px; border: 1px solid #2c313d; background: #0f1115; color: inherit; font: inherit; }
      .chips { display: flex; gap: 6px; flex-wrap: wrap; }
      .chip { padding: 4px 9px; border-radius: 999px; border: 1px solid #2c313d; background: transparent; color: inherit; cursor: pointer; font: 600 11px/1.4 inherit; font-family: inherit; text-transform: uppercase; }
      .chip[aria-pressed=true] { background: #2f80ed; border-color: #2f80ed; color: #fff; }
      ul { list-style: none; margin: 0; padding: 0 6px; overflow-y: auto; border-top: 1px solid #2c313d; border-bottom: 1px solid #2c313d; }
      li label { display: grid; grid-template-columns: 18px 46px minmax(0, 1fr); gap: 8px; align-items: center; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
      li label:hover { background: #1d2029; }
      .ext { font: 700 10px/1 inherit; font-family: inherit; text-align: center; padding: 3px 0; border-radius: 4px; background: #222631; color: #9cc3ff; text-transform: uppercase; }
      .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .u { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #8b93a5; font-size: 11px; }
      .more { padding: 10px; text-align: center; }
      footer { justify-content: space-between; }
      button.b { padding: 8px 14px; border: 0; border-radius: 7px; background: #222631; color: inherit; cursor: pointer; font: inherit; }
      button.primary { background: #2f80ed; color: #fff; font-weight: 600; }
      button.warn { background: #d99a00; color: #111; }
      button:disabled { opacity: .5; cursor: default; }
      button:focus-visible, input:focus-visible, .chip:focus-visible { outline: 2px solid #9cc3ff; outline-offset: 2px; }
      .empty { padding: 40px 10px; text-align: center; color: #8b93a5; }
      @media (prefers-color-scheme: light) {
        .panel { background: #fff; color: #1d2230; border-color: #dfe3ea; }
        header, ul { border-color: #dfe3ea; }
        input[type=search] { background: #f6f8fb; border-color: #dfe3ea; }
        .chip { border-color: #dfe3ea; }
        li label:hover { background: #f1f4f9; }
        .ext, button.b:not(.primary):not(.warn) { background: #eef2f8; }
        .ext { color: #1f5fbf; }
      }
    </style>
    <div class="back" part="back">
      <div class="panel" role="dialog" aria-modal="true" aria-labelledby="ttl">
        <header><h1 id="ttl">Pick links to download</h1><span class="muted" id="total"></span></header>
        <div class="bar">
          <input type="search" id="q" placeholder="Filter by name or address" aria-label="Filter links" />
          <div class="chips" id="chips" aria-label="File types"></div>
        </div>
        <ul id="list"></ul>
        <footer>
          <div style="display:flex;gap:6px">
            <button class="b" id="all">Select shown</button>
            <button class="b" id="none">Clear shown</button>
          </div>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="muted" id="count"></span>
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
  let confirmArmed = false;

  const typeOf = (l) => l.ext || 'page';
  const visible = () =>
    links.filter((l) => (!chosenTypes.size || chosenTypes.has(typeOf(l))) && (!query || l.url.toLowerCase().includes(query) || l.text.toLowerCase().includes(query)));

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
    $('send').textContent = n ? `Send ${n.toLocaleString()} to Rea DM` : 'Send to Rea DM';
    $('send').disabled = !n;
  }

  function draw() {
    const v = visible();
    $('total').textContent = `${links.length.toLocaleString()} links${capped ? ` (first ${MAX.toLocaleString()} only)` : ''}`;
    const list = $('list');
    if (!links.length) {
      list.innerHTML = '<li class="empty">No links on this page' + (args.selectionOnly ? ' selection' : '') + '.</li>';
    } else if (!v.length) {
      list.innerHTML = '<li class="empty">Nothing matches the filter.</li>';
    } else {
      list.replaceChildren(
        ...v.slice(0, SHOWN).map((l) => {
          const li = document.createElement('li');
          const label = document.createElement('label');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = l.on;
          cb.addEventListener('change', () => ((l.on = cb.checked), count()));
          const ext = document.createElement('span');
          ext.className = 'ext';
          ext.textContent = typeOf(l).slice(0, 5);
          const txt = document.createElement('div');
          txt.style.minWidth = '0';
          const t = document.createElement('div');
          t.className = 't';
          t.textContent = l.text || decodeURIComponentSafe(l.url.split('/').pop() || l.url);
          const u = document.createElement('div');
          u.className = 'u';
          u.textContent = l.url;
          txt.append(t, u);
          label.append(cb, ext, txt);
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
  $('q').addEventListener('input', (e) => {
    query = e.target.value.trim().toLowerCase();
    draw();
  });
  $('all').addEventListener('click', () => (visible().forEach((l) => (l.on = true)), draw()));
  $('none').addEventListener('click', () => (visible().forEach((l) => (l.on = false)), draw()));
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
    $('send').disabled = true;
    $('send').textContent = 'Sending…';
    chrome.runtime.sendMessage({ type: 'pickedLinks', links: picked }, (r) => {
      if (chrome.runtime.lastError || !r?.ok) {
        $('send').disabled = false;
        $('send').textContent = 'Try again';
        $('count').textContent = r?.error || 'Rea DM did not answer';
        return;
      }
      close();
    });
  });

  draw();
  document.documentElement.appendChild(host);
  $('q').focus();
})();
