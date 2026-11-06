'use strict';

// Small DOM helpers shared by app.js. Every value from a server or a user
// goes through textContent / attributes, never through innerHTML.

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const fmt = {
  bytes(n) {
    if (!(n >= 0)) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
    return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : 1)} ${u[i]}`;
  },
  speed(n) {
    return n > 0 ? fmt.bytes(n) + '/s' : '';
  },
  eta(sec) {
    if (!isFinite(sec) || sec <= 0) return '';
    sec = Math.round(sec);
    const d = Math.floor(sec / 86400);
    const hh = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d) return `${d}d ${hh}h`;
    if (hh) return `${hh}h ${m}m`;
    if (m) return `${m}m ${s}s`;
    return `${s}s`;
  },
  date(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const today = new Date();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === today.toDateString() ? time : `${d.toLocaleDateString()} ${time}`;
  },
};

function toast(text, kind = '') {
  const el = h('div', { class: `toast ${kind}`, text });
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 3500);
}

/**
 * modal({ title, body: Node|Node[], buttons: [{label, primary, danger, onClick(close) -> false keeps open}], wide, footerLeft })
 */
function modal({ title, body, buttons = [], wide = false, footerLeft = null, onClose = null }) {
  const root = $('#modal-root');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose && onClose();
  };
  const footer = h(
    'footer',
    {},
    footerLeft ? h('div', { class: 'left' }, footerLeft) : null,
    buttons.map((b) =>
      h('button', {
        class: `btn ${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}`,
        text: b.label,
        onClick: async () => {
          if (!b.onClick) return close();
          try {
            const keep = await b.onClick(close);
            if (keep !== false) close();
          } catch (e) {
            toast(e.message, 'error');
          }
        },
      })
    )
  );
  const box = h(
    'div',
    { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog' },
    h('header', {}, title, h('button', { class: 'icon-btn', title: 'Close', text: '✕', onClick: close })),
    h('div', { class: 'content' }, body),
    footer
  );
  const overlay = h('div', { class: 'overlay', onMousedown: (e) => e.target === overlay && close() }, box);
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
      const primary = $('footer .btn.primary', box);
      if (primary) {
        e.preventDefault();
        primary.click();
      }
    }
  };
  document.addEventListener('keydown', onKey, true);
  root.append(overlay);
  const first = $('input:not([type=checkbox]), select, textarea', box);
  if (first) setTimeout(() => first.focus(), 0);
  return { close, box, footer };
}

function confirmBox(title, text, { okLabel = 'OK', danger = false, extra = null } = {}) {
  return new Promise((resolve) => {
    let result = false;
    modal({
      title,
      body: [h('p', { text }), extra],
      buttons: [
        { label: 'Cancel' },
        { label: okLabel, primary: !danger, danger, onClick: () => void (result = true) },
      ],
      onClose: () => resolve(result),
    });
  });
}

function contextMenu(x, y, items) {
  const menu = $('#ctx');
  menu.replaceChildren(
    ...items.map((it) =>
      it === '-'
        ? h('hr')
        : h('div', {
            class: it.disabled ? 'disabled' : '',
            text: it.label,
            onClick: () => {
              menu.hidden = true;
              it.onClick();
            },
          })
    )
  );
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  menu.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
}
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#ctx')) $('#ctx').hidden = true;
});

function field(label, control, hint) {
  return [h('label', { text: label }), hint ? h('div', {}, control, h('div', { class: 'hint', text: hint })) : control];
}
