'use strict';

// Shows a "Download video" button over playing videos. The button lives in a
// closed shadow root so page styles can't change it and the page can't read it.
(() => {
  if (window.__reaDmVideoButton) return;
  window.__reaDmVideoButton = true;

  const MIN_W = 200;
  const MIN_H = 120;
  let enabled = true;
  let host = null;
  let button = null;
  let target = null;
  let hideTimer = 0;
  let labelTimer = 0;

  chrome.runtime.sendMessage({ type: 'contentConfig' }, (cfg) => {
    if (chrome.runtime.lastError) return;
    enabled = cfg?.mediaButton !== false;
  });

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
      button {
        all: initial;
        display: flex; align-items: center; gap: 6px;
        font: 600 12px/1 "Segoe UI", system-ui, sans-serif;
        color: #fff; background: rgba(23, 92, 211, .92);
        border: 1px solid rgba(255,255,255,.25); border-radius: 6px;
        padding: 7px 10px; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.35);
      }
      button:hover { background: rgba(47, 128, 237, 1); }
      button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
      svg { width: 14px; height: 14px; }
    `;
    button = document.createElement('button');
    button.type = 'button';
    button.title = 'Download this video with Rea DM';
    button.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"/></svg><span>Download video</span>';
    button.addEventListener('click', onClick, true);
    button.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    button.addEventListener('mouseleave', scheduleHide);
    root.append(style, button);
    attachHost();
  }

  // In fullscreen only the fullscreen element and its children are painted.
  function attachHost() {
    if (!host) return;
    const parent = document.fullscreenElement || document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  function place() {
    if (!host || !target || !target.isConnected) return hide();
    if (!host.isConnected) attachHost();
    const r = target.getBoundingClientRect();
    if (r.width < MIN_W || r.height < MIN_H) return hide();
    host.style.top = `${Math.max(4, r.top + 10)}px`;
    host.style.left = `${Math.max(4, r.right - 150)}px`;
    host.style.display = 'block';
  }

  function hide() {
    if (host) host.style.display = 'none';
    target = null;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 1800);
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
        if (!v) return scheduleHide();
        clearTimeout(hideTimer);
        ensureButton();
        target = v;
        place();
        scheduleHide();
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

  function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const v = target;
    const src = v ? v.currentSrc || v.src || '' : '';
    const label = button.querySelector('span');
    label.textContent = 'Sending…';
    const done = (text) => {
      label.textContent = text;
      clearTimeout(labelTimer);
      labelTimer = setTimeout(() => (label.textContent = 'Download video'), 2500);
    };
    // No usable answer means the extension itself is out of date or was reloaded,
    // not that the desktop app is down: the background script reports that case.
    const stale = 'Reload Rea extension and this page';
    try {
      chrome.runtime.sendMessage({ type: 'videoButton', src, title: document.title }, (r) => {
        if (chrome.runtime.lastError || !r) return done(stale);
        done(r.ok ? 'Sent to Rea DM' : r.error || 'Rea DM is not running');
      });
    } catch {
      done(stale);
    }
  }
})();
