'use strict';

// 1. Remembers Alt+click (keep this download in the browser) and Shift+click
//    (choose where to save it in Rea DM) on links, for the next download.
// 2. Shows a "Download video" button over playing videos. The button lives in a
//    closed shadow root so page styles can't change it and the page can't read it.
(() => {
  if (window.__reaDmVideoButton) return;
  window.__reaDmVideoButton = true;

  const MIN_W = 200;
  const MIN_H = 120;
  const SHOW_DELAY_MS = 250; // a pointer just passing over a video does not flash the button
  let enabled = true;
  let host = null;
  let button = null;
  let label = null;
  let menuBtn = null;
  let menu = null;
  let target = null;
  let hideTimer = 0;
  let showTimer = 0;
  let labelTimer = 0;
  let busy = false;

  const send = (msg, cb) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => cb?.(chrome.runtime.lastError ? null : r));
    } catch {
      cb?.(null); // the extension was reloaded: this page still runs the old script
    }
  };

  send({ type: 'contentConfig' }, (cfg) => {
    if (cfg) enabled = cfg.mediaButton !== false;
  });

  // ---------- modifier clicks on links ----------
  const onLinkClick = (e) => {
    if (!e.altKey && !e.shiftKey) return;
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || !/^https?:/i.test(a.href)) return;
    send({ type: 'linkClick', url: a.href, alt: e.altKey, shift: e.shiftKey && !e.altKey });
  };
  document.addEventListener('click', onLinkClick, true);

  // ---------- video button ----------
  const ICON = {
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"/></svg>',
    spin: '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 7v6m0 4h.01"/></svg>',
  };

  function ensureButton() {
    if (host) {
      if (!host.isConnected) attachHost();
      return;
    }
    host = document.createElement('rea-dm-video-button');
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; top: 0; left: 0; display: none;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .wrap { display: flex; font: 600 12px/1 "Segoe UI", system-ui, sans-serif; border-radius: 7px; box-shadow: 0 2px 10px rgba(0,0,0,.35); opacity: 0; transform: translateY(-3px); transition: opacity .12s, transform .12s; }
      .wrap.shown { opacity: 1; transform: none; }
      button {
        all: initial; display: flex; align-items: center; gap: 6px; font: inherit; cursor: pointer;
        color: #fff; background: rgba(23, 92, 211, .94); border: 1px solid rgba(255,255,255,.25);
        padding: 7px 10px;
      }
      .main { border-radius: 7px 0 0 7px; }
      .more { border-radius: 0 7px 7px 0; border-left: 0; padding: 7px 7px; }
      .wrap.single .main { border-radius: 7px; }
      .wrap.single .more { display: none; }
      .light button { color: #123; background: rgba(255,255,255,.95); border-color: rgba(0,0,0,.15); }
      button:hover { filter: brightness(1.12); }
      button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
      .ok button { background: rgba(31, 157, 85, .95); color: #fff; }
      .error button { background: rgba(229, 72, 77, .95); color: #fff; }
      svg { width: 14px; height: 14px; flex: none; }
      .spin { animation: spin .8s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .wrap { transition: none; } .spin { animation: none; } }
      .menu { position: absolute; top: calc(100% + 4px); right: 0; min-width: 220px; max-height: 260px; overflow-y: auto; background: #1b1e25; color: #e4e7ee; border: 1px solid #2c313d; border-radius: 8px; padding: 4px; box-shadow: 0 8px 24px rgba(0,0,0,.4); }
      .light .menu { background: #fff; color: #1d2230; border-color: #dfe3ea; }
      .menu button { all: initial; display: flex; justify-content: space-between; gap: 10px; width: 100%; box-sizing: border-box; padding: 7px 9px; border-radius: 5px; font: 12px/1.2 "Segoe UI", system-ui, sans-serif; color: inherit; cursor: pointer; }
      .menu button:hover, .menu button:focus-visible { background: rgba(47,128,237,.18); outline: none; }
      .menu .q { font-weight: 700; }
      .menu .s { opacity: .7; }
      .menu .none { padding: 8px 9px; opacity: .7; font-size: 12px; }
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap single';
    wrap.style.position = 'relative';
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'main';
    button.title = 'Download this video with Rea DM';
    button.innerHTML = `${ICON.down}<span>Download video</span>`;
    label = button.querySelector('span');
    menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'more';
    menuBtn.title = 'Choose a stream';
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
    button.addEventListener('click', (e) => onClick(e, null), true);
    menuBtn.addEventListener('click', toggleMenu, true);
    wrap.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    wrap.addEventListener('mouseleave', scheduleHide);
    wrap.append(button, menuBtn);
    root.append(style, wrap);
    attachHost();
  }

  const wrapEl = () => button?.parentNode;

  // In fullscreen only the fullscreen element and its children are painted.
  function attachHost() {
    if (!host) return;
    const parent = document.fullscreenElement || document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  // Match the page: a light page gets a light button.
  function pageIsLight() {
    const bg = getComputedStyle(document.body || document.documentElement).backgroundColor;
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(bg);
    if (!m || (m[4] !== undefined && +m[4] === 0)) return !matchMedia('(prefers-color-scheme: dark)').matches;
    return 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] > 160;
  }

  function place() {
    if (!host || !target || !target.isConnected) return hide();
    if (!host.isConnected) attachHost();
    const r = target.getBoundingClientRect();
    if (r.width < MIN_W || r.height < MIN_H) return hide();
    host.style.top = `${Math.max(4, r.top + 10)}px`;
    host.style.left = `${Math.max(4, r.right - 190)}px`;
    if (host.style.display !== 'block') {
      host.style.display = 'block';
      wrapEl().classList.toggle('light', pageIsLight());
      requestAnimationFrame(() => wrapEl()?.classList.add('shown'));
      updateStreams();
    }
  }

  function hide() {
    if (busy) return; // keep the result visible until it has been read
    if (host) {
      host.style.display = 'none';
      wrapEl()?.classList.remove('shown');
    }
    closeMenu();
    target = null;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 1800);
  }

  // Show the stream menu only when the extension saw more than one stream.
  let streams = [];
  function updateStreams() {
    send({ type: 'tabMedia' }, (r) => {
      streams = r?.ok ? r.items.slice().reverse() : [];
      wrapEl()?.classList.toggle('single', streams.length < 2);
    });
  }

  function quality(item) {
    const m = /(?:^|[^\d])(2160|1440|1080|720|540|480|360|240)p?(?:[^\d]|$)/.exec(item.url);
    return m ? `${m[1]}p` : item.kind === 'hls' ? 'HLS' : item.kind === 'dash' ? 'DASH' : (item.mime || 'file').split('/')[1]?.toUpperCase() || 'File';
  }
  const mb = (n) => (n ? `${(n / 1048576).toFixed(n > 1048576 * 10 ? 0 : 1)} MB` : '');

  function toggleMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    if (menu) return closeMenu();
    menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');
    if (!streams.length) {
      menu.innerHTML = '<div class="none">No other streams seen yet.</div>';
    }
    for (const item of streams) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      const q = document.createElement('span');
      q.className = 'q';
      q.textContent = quality(item);
      const s = document.createElement('span');
      s.className = 's';
      s.textContent = mb(item.size) || (item.kind === 'file' ? '' : 'stream');
      b.append(q, s);
      b.addEventListener('click', (ev) => {
        closeMenu();
        onClick(ev, item);
      });
      menu.append(b);
    }
    wrapEl().append(menu);
    menuBtn.setAttribute('aria-expanded', 'true');
    menu.querySelector('button')?.focus();
  }

  function closeMenu() {
    menu?.remove();
    menu = null;
    menuBtn?.setAttribute('aria-expanded', 'false');
  }

  // Live HTMLCollection: O(1) length check on pages without videos and no NodeList allocation.
  const videos = document.getElementsByTagName('video');

  // Players put overlays above the <video>, so hit-test by geometry instead of
  // relying on mouse events reaching the element.
  function videoAt(x, y) {
    let best = null;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) continue;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      if (!best || r.width * r.height > best.area) best = { v, area: r.width * r.height };
    }
    return best?.v || null;
  }

  let pending = false;
  document.addEventListener(
    'mousemove',
    (e) => {
      if (!enabled || pending || (!videos.length && !target)) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        const v = videoAt(e.clientX, e.clientY);
        if (!v) {
          clearTimeout(showTimer);
          return scheduleHide();
        }
        clearTimeout(hideTimer);
        if (v === target && host?.isConnected && host.style.display === 'block') return scheduleHide();
        clearTimeout(showTimer);
        showTimer = setTimeout(() => {
          ensureButton();
          target = v;
          place();
          scheduleHide();
        }, target ? 0 : SHOW_DELAY_MS);
      });
    },
    { passive: true, capture: true }
  );
  addEventListener('scroll', () => target && place(), { passive: true, capture: true });
  addEventListener('resize', () => target && place(), { passive: true });
  document.addEventListener('fullscreenchange', () => {
    attachHost();
    if (target) place();
  });

  function setLook(state, text, icon) {
    const w = wrapEl();
    w.classList.remove('ok', 'error');
    if (state) w.classList.add(state);
    button.innerHTML = `${ICON[icon]}<span></span>`;
    label = button.querySelector('span');
    label.textContent = text;
  }

  function onClick(e, item) {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    busy = true;
    const v = target;
    const src = v ? v.currentSrc || v.src || '' : '';
    setLook('', 'Sending…', 'spin');
    button.setAttribute('aria-busy', 'true');
    const done = (ok, text) => {
      button.removeAttribute('aria-busy');
      setLook(ok ? 'ok' : 'error', text, ok ? 'ok' : 'err');
      clearTimeout(labelTimer);
      labelTimer = setTimeout(
        () => {
          busy = false;
          setLook('', 'Download video', 'down');
          scheduleHide();
        },
        ok ? 1800 : 4000
      );
    };
    // No usable answer means the extension itself is out of date or was reloaded,
    // not that the desktop app is down: the background script reports that case.
    send({ type: 'videoButton', src, item, title: document.title }, (r) => {
      if (!r) return done(false, 'Reload the page');
      done(r.ok, r.ok ? 'Sent to Rea DM' : r.error || 'Rea DM is not running');
    });
  }
})();
