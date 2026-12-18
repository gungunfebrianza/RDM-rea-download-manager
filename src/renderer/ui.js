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

function toast(text, kind = '', { action = null, actions = null, duration = null } = {}) {
  const ms = duration ?? (kind === 'error' ? 10000 : 4500);
  const actList = Array.isArray(actions) ? actions : action ? [action] : [];
  const el = h(
    'div',
    { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    h('span', { text }),
    ...actList.map((a) => h('button', { class: 'toast-action', text: a.label, onClick: () => (a.onClick(), el.remove()) })),
    h('button', { class: 'toast-close', text: '×', title: 'Dismiss', 'aria-label': 'Dismiss notification', onClick: () => el.remove() })
  );
  const box = $('#toasts');
  while (box.children.length >= 5) box.firstElementChild.remove();
  box.append(el);
  let timer = setTimeout(() => el.remove(), ms);
  const pause = () => clearTimeout(timer);
  const resume = () => {
    clearTimeout(timer);
    timer = setTimeout(() => el.remove(), Math.min(ms, 2200));
  };
  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', (e) => {
    if (!el.contains(e.relatedTarget)) resume();
  });
}

/**
 * modal({ title, body: Node|Node[], buttons: [{label, primary, danger, onClick(close) -> false keeps open}], wide, footerLeft })
 */
function modal({ title, body, buttons = [], wide = false, footerLeft = null, onClose = null }) {
  const root = $('#modal-root');
  const previousFocus = document.activeElement;
  const titleId = `modal-title-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose && onClose();
    if (previousFocus?.isConnected) previousFocus.focus();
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
          const all = $$('button', footer);
          all.forEach((button) => (button.disabled = true));
          try {
            const keep = await b.onClick(close);
            if (keep !== false) close();
          } catch (e) {
            toast(e.message, 'error');
          } finally {
            if (!closed) all.forEach((button) => (button.disabled = false));
          }
        },
      })
    )
  );
  const box = h(
    'div',
    { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
    h('header', {}, h('span', { id: titleId, text: title }), h('button', { class: 'icon-btn', title: 'Close', 'aria-label': 'Close dialog', text: '✕', onClick: close })),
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
    } else if (e.key === 'Tab') {
      const focusable = $$('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])', box);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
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
            role: 'menuitem',
            tabIndex: it.disabled ? -1 : 0,
            'aria-disabled': it.disabled ? 'true' : 'false',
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
  $('div:not(.disabled)', menu)?.focus();
}
$('#ctx').addEventListener('keydown', (e) => {
  const items = $$('[role=menuitem]:not(.disabled)', e.currentTarget);
  let i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') i = (i + 1) % items.length;
  else if (e.key === 'ArrowUp') i = (i - 1 + items.length) % items.length;
  else if (e.key === 'Escape') return void (e.currentTarget.hidden = true);
  else if (e.key === 'Enter' || e.key === ' ') return document.activeElement?.click();
  else return;
  e.preventDefault();
  items[i]?.focus();
});
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#ctx')) $('#ctx').hidden = true;
});

function field(label, control, hint) {
  return [h('label', { text: label }), hint ? h('div', {}, control, h('div', { class: 'hint', text: hint })) : control];
}

// Only the settings a dialog actually changed. A dialog works on a copy taken when
// it opened; writing the whole copy back would undo anything that changed
// elsewhere meanwhile (a site skipped from the extension, a browser paired).
function changedSettings(base, draft) {
  const out = {};
  for (const [k, v] of Object.entries(draft)) {
    if (JSON.stringify(v) !== JSON.stringify(base[k])) out[k] = v;
  }
  return out;
}
