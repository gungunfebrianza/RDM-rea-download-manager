'use strict';

// A small notice in the page ("Sent to Rea DM · Undo"). It lives in a closed
// shadow root so page styles cannot change it and the page cannot read it.
// Injected on demand by background.js; defining it twice is harmless.
(() => {
  if (window.__reaDmToast) return;

  let host = null;
  let stack = null;

  function ensureHost() {
    if (host?.isConnected) return;
    host = document.createElement('rea-dm-notice');
    host.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; right: 16px; bottom: 16px;';
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { color-scheme: light dark; }
      .stack { display: flex; flex-direction: column; gap: 8px; align-items: flex-end; font: 13px/1.35 "Segoe UI", system-ui, sans-serif; }
      .toast {
        display: grid; grid-template-columns: 20px minmax(0, 1fr); gap: 2px 10px; align-items: start;
        width: 320px; box-sizing: border-box; padding: 10px 12px; border-radius: 10px;
        background: #1b1e25; color: #e4e7ee; border: 1px solid #2c313d;
        box-shadow: 0 8px 28px rgba(0,0,0,.35);
        animation: in .18s ease-out; position: relative; overflow: hidden;
      }
      .toast.out { animation: out .16s ease-in forwards; }
      @media (prefers-color-scheme: light) {
        .toast { background: #fff; color: #1d2230; border-color: #dfe3ea; box-shadow: 0 8px 28px rgba(20,30,60,.18); }
        .detail { color: #5b6478 !important; }
        button { background: #eef2f8 !important; color: #1d2230 !important; }
      }
      @media (prefers-reduced-motion: reduce) { .toast, .toast.out { animation: none; } .bar { display: none; } }
      .icon { width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-weight: 700; font-size: 12px; color: #fff; background: #2f80ed; }
      .ok .icon { background: #1f9d55; }
      .error .icon { background: #e5484d; }
      .info .icon { background: #7d8597; }
      .text { font-weight: 600; }
      .detail { grid-column: 2; color: #9aa3b5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .actions { grid-column: 2; display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
      button {
        all: initial; font: 600 12px/1 "Segoe UI", system-ui, sans-serif; cursor: pointer;
        padding: 6px 10px; border-radius: 6px; background: #2a2f3b; color: #e4e7ee;
      }
      button:hover { filter: brightness(1.15); }
      button:focus-visible { outline: 2px solid #9cc3ff; outline-offset: 2px; }
      button.close { position: absolute; top: 6px; right: 6px; padding: 2px 6px; background: transparent !important; opacity: .6; }
      .bar { position: absolute; left: 0; bottom: 0; height: 2px; background: #2f80ed; animation: bar linear forwards; }
      .toast:hover .bar { animation-play-state: paused; }
      @keyframes in { from { opacity: 0; transform: translateY(8px); } }
      @keyframes out { to { opacity: 0; transform: translateY(8px); } }
      @keyframes bar { from { width: 100%; } to { width: 0; } }
    `;
    stack = document.createElement('div');
    stack.className = 'stack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    root.append(style, stack);
    document.documentElement.appendChild(host);
  }

  window.__reaDmToast = ({ id, text, detail = '', kind = 'ok', ms = 4500, actions = [] }) => {
    ensureHost();
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = kind === 'error' ? '!' : kind === 'info' ? 'i' : '✓';
    const t = document.createElement('div');
    t.className = 'text';
    t.textContent = text;
    el.append(icon, t);
    if (detail) {
      const d = document.createElement('div');
      d.className = 'detail';
      d.textContent = detail;
      d.title = detail;
      el.append(d);
    }
    let timer = 0;
    let left = ms;
    let started = Date.now();
    const close = () => {
      clearTimeout(timer);
      el.classList.add('out');
      setTimeout(() => el.remove(), 170);
    };
    if (actions.length) {
      const row = document.createElement('div');
      row.className = 'actions';
      for (const a of actions) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = a.label;
        b.addEventListener('click', () => {
          b.textContent = '…';
          row.querySelectorAll('button').forEach((x) => (x.disabled = true));
          chrome.runtime.sendMessage({ type: 'toastAction', id, key: a.key }, (r) => {
            if (chrome.runtime.lastError || !r?.ok) {
              t.textContent = r?.error || 'Rea DM did not answer';
              el.className = 'toast error';
              icon.textContent = '!';
              timer = setTimeout(close, 3500);
            } else close();
          });
        });
        row.append(b);
      }
      el.append(row);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'close';
    x.textContent = '✕';
    x.setAttribute('aria-label', 'Close');
    x.addEventListener('click', close);
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.animationDuration = `${ms}ms`;
    el.append(x, bar);
    // Hovering keeps it open, so there is time to press Undo.
    el.addEventListener('mouseenter', () => {
      clearTimeout(timer);
      left -= Date.now() - started;
    });
    el.addEventListener('mouseleave', () => {
      started = Date.now();
      timer = setTimeout(close, Math.max(1200, left));
    });
    stack.append(el);
    while (stack.children.length > 3) stack.firstChild.remove();
    timer = setTimeout(close, ms);
  };
})();
