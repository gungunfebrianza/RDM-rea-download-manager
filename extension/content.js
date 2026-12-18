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
  let appMediaButton = true;
  let siteHidden = false;
  let enabled = true;
  let btnPos = 'top-right';
  let isPlaylist = false;
  let isVideoSite = false;
  let lastPageUrl = typeof location !== 'undefined' ? location.href : '';
  let host = null;
  let button = null;
  let label = null;
  let menuBtn = null;
  let closeBtn = null;
  let menu = null;
  let target = null;
  let hideTimer = 0;
  let showTimer = 0;
  let labelTimer = 0;
  let busy = false;

  const defaultLabel = () => (isPlaylist ? 'Download playlist…' : 'Download video');

  const send = (msg, cb) => {
    let settled = false;
    let timer = 0;
    const finish = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cb?.(response);
    };
    // App auto-launch can take up to 50 seconds. A lost worker reply must
    // still release the video button, and late replies must not reset a retry.
    if (cb) timer = setTimeout(() => finish({ ok: false, error: 'No reply; check Rea DM and reload the extension/page' }), 60000);
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        const error = chrome.runtime.lastError;
        finish(error ? { ok: false, error: error.message || 'Reload the extension/page' } : r);
      });
    } catch {
      finish(null); // the extension was reloaded: this page still runs the old script
    }
  };

  send({ type: 'contentConfig' }, (cfg) => {
    if (!cfg || cfg.ok === false) return;
    appMediaButton = cfg.mediaButton !== false;
    siteHidden = !!cfg.hidden;
    enabled = appMediaButton && !siteHidden;
    if (cfg.videoBtnPos) btnPos = cfg.videoBtnPos;
    isPlaylist = !!cfg.isPlaylist;
  });

  // Live config updates pushed from background when settings change (no tab reload needed).
  chrome.runtime?.onMessage?.addListener((msg) => {
    if (msg?.type !== 'configUpdate') return;
    if (msg.videoBtnPos) btnPos = msg.videoBtnPos;
    if (typeof msg.mediaButton === 'boolean') appMediaButton = msg.mediaButton;
    if (Array.isArray(msg.videoBtnSkipSites)) {
      const h = (typeof location !== 'undefined' && location.hostname ? location.hostname : '').toLowerCase();
      if (h) {
        siteHidden = msg.videoBtnSkipSites.some((pat) => {
          const re = new RegExp('^' + String(pat).split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
          return re.test(h);
        });
      }
    }
    enabled = appMediaButton && !siteHidden;
    if (!enabled) hide();
    if (target && host?.style.display === 'block') {
      wrapEl()?.classList.toggle('pos-left', btnPos === 'top-left');
      wrapEl()?.classList.toggle('pos-bottom', btnPos === 'bottom-right');
      place();
    }
  });

  // ---------- modifier clicks + automatic checksum harvesting on download links ----------
  const DL_HINT_RE = /(\.[a-z0-9]{2,6}([?#]|$)|\/(download|releases|files?|assets?|artifacts?|dist|mirror)\b)/i;

  function harvestChecksumNear(a) {
    const direct512 = a.getAttribute?.('data-sha512');
    if (direct512 && /^[0-9a-f]{128}$/i.test(direct512.trim())) return `sha512:${direct512.trim().toLowerCase()}`;
    const direct256 = a.getAttribute?.('data-sha256') || a.getAttribute?.('data-checksum');
    if (direct256 && /^[0-9a-f]{64}$/i.test(direct256.trim())) return `sha256:${direct256.trim().toLowerCase()}`;
    const directMd5 = a.getAttribute?.('data-md5');
    if (directMd5 && /^[0-9a-f]{32}$/i.test(directMd5.trim())) return `md5:${directMd5.trim().toLowerCase()}`;
    // Skip expensive ancestor text scans for plain navigation links that don't look like file downloads.
    if (!a.hasAttribute?.('download') && !DL_HINT_RE.test(a.href)) return '';
    const box = a.closest?.('tr, li, .release-asset, .Box-row, article') || a.parentElement;
    const text = String(box?.textContent || '').slice(0, 2048);
    if (!text) return '';
    const labeled = /\b(sha-?512|sha-?256|sha-?1|md5)\s*[:=\-]?\s*([0-9a-f]{32,128})\b/i.exec(text);
    if (labeled) {
      const alg = labeled[1].toLowerCase().replace('-', '');
      const hex = labeled[2].toLowerCase();
      if ((alg === 'sha512' && hex.length === 128) || (alg === 'sha256' && hex.length === 64) || (alg === 'sha1' && hex.length === 40) || (alg === 'md5' && hex.length === 32)) {
        return `${alg}:${hex}`;
      }
    }
    const bare256 = /\b([0-9a-f]{64})\b/i.exec(text);
    if (bare256) return `sha256:${bare256[1].toLowerCase()}`;
    return '';
  }

  const onLinkClick = (e) => {
    const a = typeof Element !== 'undefined' && e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a || !/^https?:/i.test(a.href)) return;
    const checksum = harvestChecksumNear(a);
    if (!e.altKey && !e.shiftKey && !checksum) return;
    send({ type: 'linkClick', url: a.href, alt: !!e.altKey, shift: !!e.shiftKey && !e.altKey, checksum: checksum || undefined });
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
      .more { border-left: 0; padding: 7px 7px; }
      .close { border-radius: 0 7px 7px 0; border-left: 0; padding: 7px 7px; opacity: .88; }
      .close:hover { opacity: 1; }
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
      .wrap.pos-left .menu { right: auto; left: 0; }
      .wrap.pos-bottom .menu { top: auto; bottom: calc(100% + 4px); }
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
    button.innerHTML = `${ICON.down}<span>${defaultLabel()}</span>`;
    label = button.querySelector('span');
    menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'more';
    menuBtn.title = 'Choose quality or stream';
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'close';
    closeBtn.title = 'Hide button on this site';
    closeBtn.setAttribute('aria-label', 'Hide button on this site');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    button.addEventListener('click', (e) => onClick(e, null), true);
    menuBtn.addEventListener('click', toggleMenu, true);
    closeBtn.addEventListener(
      'click',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        enabled = false;
        hide();
        send({ type: 'hideVideoBtnOnSite' });
      },
      true
    );
    wrap.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    wrap.addEventListener('mouseleave', scheduleHide);
    wrap.append(button, menuBtn, closeBtn);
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
    const wasHidden = host.style.display !== 'block';
    if (wasHidden) {
      host.style.display = 'block';
      wrapEl().classList.toggle('light', pageIsLight());
      wrapEl().classList.toggle('pos-left', btnPos === 'top-left');
      wrapEl().classList.toggle('pos-bottom', btnPos === 'bottom-right');
      requestAnimationFrame(() => wrapEl()?.classList.add('shown'));
      updateStreams();
    }
    const bw = host.offsetWidth || 195;
    const bh = host.offsetHeight || 30;
    const left = btnPos === 'top-left' ? Math.max(4, r.left + 10) : Math.max(4, r.right - bw - 10);
    const top = btnPos === 'bottom-right' ? Math.max(4, r.bottom - bh - 46) : Math.max(4, r.top + 10);
    host.style.top = `${top}px`;
    host.style.left = `${left}px`;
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

  // Show the quality/stream menu on video sites or whenever streams/variants are detected.
  let streams = [];
  function updateStreams() {
    send({ type: 'tabMedia' }, (r) => {
      streams = r?.ok ? r.items.slice().reverse() : [];
      isVideoSite = !!r?.videoSite;
      isPlaylist = !!r?.isPlaylist;
      if (!busy && label) label.textContent = defaultLabel();
      const hasVariants = streams.some((s) => s.variants?.length > 0);
      wrapEl()?.classList.toggle('single', !isVideoSite && streams.length < 2 && !hasVariants);
    });
  }

  function quality(item) {
    const m = /(?:^|[^\d])(2160|1440|1080|720|540|480|360|240)p?(?:[^\d]|$)/.exec(item.url);
    if (item.kind === 'subtitle') return 'Subtitle';
    return m ? `${m[1]}p` : item.kind === 'hls' ? 'HLS' : item.kind === 'dash' ? 'DASH' : (item.mime || 'file').split('/')[1]?.toUpperCase() || 'File';
  }
  const mb = (n) => (n ? `${(n / 1048576).toFixed(n > 1048576 * 10 ? 0 : 1)} MB` : '');

  function addMenuRow(leftText, rightText, onSelect) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    const q = document.createElement('span');
    q.className = 'q';
    q.textContent = leftText;
    const s = document.createElement('span');
    s.className = 's';
    s.textContent = rightText;
    b.append(q, s);
    b.addEventListener('click', (ev) => {
      closeMenu();
      onSelect(ev);
    });
    menu.append(b);
  }

  function toggleMenu(e) {
    e.preventDefault();
    e.stopPropagation();
    if (menu) return closeMenu();
    menu = document.createElement('div');
    menu.className = 'menu';
    menu.setAttribute('role', 'menu');
    if (streams.length) {
      for (const item of streams) {
        if (item.variants?.length) {
          for (const v of item.variants) {
            const pick = v.url ? { kind: item.kind, url: v.url } : { kind: item.kind, url: item.url };
            addMenuRow(v.label, item.kind.toUpperCase(), (ev) => onClick(ev, pick, v.quality || ''));
          }
        } else {
          addMenuRow(quality(item), mb(item.size) || (item.kind === 'file' ? '' : item.kind), (ev) => onClick(ev, item));
        }
      }
    } else if (isVideoSite) {
      for (const [title, q] of [
        ['Best quality', 'best'],
        ['1080p', '1080'],
        ['720p', '720'],
        ['Audio only', 'audio'],
      ]) {
        addMenuRow(title, q === 'audio' ? 'MP3/M4A' : 'Video', (ev) => onClick(ev, null, q));
      }
    } else {
      menu.innerHTML = '<div class="none">No other streams seen yet.</div>';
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
  // Open Shadow DOM videos discovered lazily when hovering a shadow host or when playback starts.
  const shadowVideos = new Set();
  const shadowScanAt = new WeakMap();
  const SHADOW_SCAN_TTL_MS = 1500;

  function collectShadowVideos(root, depth = 0) {
    if (!root || depth > 4 || typeof root.querySelectorAll !== 'function') return;
    if (depth === 0) {
      const last = shadowScanAt.get(root) || 0;
      const now = Date.now();
      if (now - last < SHADOW_SCAN_TTL_MS) return;
      shadowScanAt.set(root, now);
    }
    for (const v of root.querySelectorAll('video')) shadowVideos.add(v);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collectShadowVideos(el.shadowRoot, depth + 1);
    }
  }

  document.addEventListener(
    'play',
    (ev) => {
      const path = ev.composedPath?.();
      if (!path) return;
      for (const node of path) {
        if (node?.tagName === 'VIDEO') {
          shadowVideos.add(node);
          break;
        }
      }
    },
    true
  );

  // Players put overlays above the <video>, so hit-test by geometry instead of
  // relying on mouse events reaching the element.
  function videoAt(x, y, ev) {
    if (ev?.target?.shadowRoot) collectShadowVideos(ev.target.shadowRoot);
    let best = null;
    const consider = (v) => {
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) return;
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return;
      if (!best || r.width * r.height > best.area) best = { v, area: r.width * r.height };
    };
    for (let i = 0; i < videos.length; i++) consider(videos[i]);
    if (shadowVideos.size) {
      for (const v of shadowVideos) {
        if (!v.isConnected) shadowVideos.delete(v);
        else consider(v);
      }
    }
    return best?.v || null;
  }

  let pending = false;
  document.addEventListener(
    'mousemove',
    (e) => {
      const hasShadowHost = !!(e.target && e.target.shadowRoot);
      if (!enabled || pending || (!videos.length && !shadowVideos.size && !hasShadowHost && !target)) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        const v = videoAt(e.clientX, e.clientY, e);
        if (!v) {
          clearTimeout(showTimer);
          return scheduleHide();
        }
        if (typeof location !== 'undefined' && location.href !== lastPageUrl) {
          lastPageUrl = location.href;
          updateStreams();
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
  let placeRaf = 0;
  const schedulePlace = () => {
    if (!target || placeRaf) return;
    placeRaf = requestAnimationFrame(() => {
      placeRaf = 0;
      if (target) place();
    });
  };
  addEventListener('scroll', schedulePlace, { passive: true, capture: true });
  addEventListener('resize', schedulePlace, { passive: true });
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

  function onClick(e, item, qualityOverride = '') {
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
          setLook('', defaultLabel(), 'down');
          scheduleHide();
        },
        ok ? 1800 : 4000
      );
    };
    // No usable answer means the extension itself is out of date or was reloaded,
    // not that the desktop app is down: the background script reports that case.
    send({ type: 'videoButton', src, item, quality: qualityOverride || undefined, title: document.title }, (r) => {
      if (!r) return done(false, 'Reload the page');
      done(r.ok, r.ok ? 'Sent to Rea DM' : r.error || 'Rea DM is not running');
    });
  }
})();
