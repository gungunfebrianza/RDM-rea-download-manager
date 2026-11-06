'use strict';

/* global h, $, $$, fmt, toast, modal, confirmBox, contextMenu, field */

// IPC errors arrive as "Error invoking remote method 'rdm:call': Error: msg"; keep only msg.
const api = {
  call: (...args) =>
    window.rdm.call(...args).catch((e) => {
      throw new Error(String(e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }),
  on: window.rdm.on,
};
const S = {
  items: new Map(),
  settings: null,
  queues: [],
  filter: { kind: 'all' },
  search: '',
  sort: { key: 'addedAt', dir: -1 },
  selected: new Set(),
  anchor: null,
  detailsClosed: false,
};

const ACTIVE = new Set(['downloading', 'connecting']);
const extOf = (name) => ((/\.([a-z0-9]{1,6})$/i.exec(name || '') || [])[1] || '').toLowerCase();

// ---------- derived values ----------

function eta(v) {
  return v.size > 0 && v.speed > 0 ? (v.size - v.downloaded) / v.speed : Infinity;
}

function queueRunning(id) {
  return S.queues.some((q) => q.id === id && q.running);
}

function statusText(v) {
  switch (v.status) {
    case 'completed':
      return 'Complete';
    case 'connecting':
      return 'Connecting…';
    case 'downloading':
      return v.size > 0 ? `${((v.downloaded / v.size) * 100).toFixed(1)}%` : fmt.bytes(v.downloaded);
    case 'error':
      return 'Error: ' + (v.error || 'failed');
    default:
      if (v.queueId && queueRunning(v.queueId)) return 'Queued';
      if (v.downloaded > 0 && v.size > 0) return `Paused ${((v.downloaded / v.size) * 100).toFixed(1)}%`;
      return v.queueId ? 'In queue' : 'Stopped';
  }
}

function progressFrac(v) {
  if (v.status === 'completed') return 1;
  return v.size > 0 ? Math.min(1, v.downloaded / v.size) : 0;
}

function visibleItems() {
  const f = S.filter;
  const q = S.search.trim().toLowerCase();
  let list = [...S.items.values()].filter((v) => {
    if (f.kind === 'unfinished' && v.status === 'completed') return false;
    if (f.kind === 'finished' && v.status !== 'completed') return false;
    if (f.kind === 'active' && !ACTIVE.has(v.status)) return false;
    if (f.kind === 'cat' && v.category !== f.id) return false;
    if (f.kind === 'queue' && v.queueId !== f.id) return false;
    if (q && !`${v.filename} ${v.url} ${v.description || ''} ${v.referer || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const { key, dir } = S.sort;
  const val = (v) =>
    key === 'eta' ? eta(v) : key === 'status' ? progressFrac(v) + (ACTIVE.has(v.status) ? 1 : 0) : key === 'filename' ? v.filename.toLowerCase() : v[key] ?? 0;
  list.sort((a, b) => {
    const x = val(a);
    const y = val(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
  return list;
}

// ---------- rendering ----------

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderList();
    renderSidebar();
    renderDetails();
    renderStatus();
    renderToolbar();
  });
}

function fileIcon(v) {
  const ext = extOf(v.filename);
  return h('span', { class: `ficon ${v.category || ''}`, text: ext.slice(0, 4) || '?' });
}

function renderList() {
  const rows = visibleItems();
  const tbody = $('#rows');
  tbody.replaceChildren(
    ...rows.map((v) => {
      const frac = progressFrac(v);
      const bar = h('i');
      bar.style.width = (frac * 100).toFixed(2) + '%';
      const cls = v.status === 'completed' ? 'done' : v.status === 'error' ? 'error' : ACTIVE.has(v.status) ? '' : 'paused';
      return h(
        'tr',
        { 'data-id': v.id, class: S.selected.has(v.id) ? 'selected' : '', title: v.url },
        h('td', { class: 'name' }, fileIcon(v), h('span', { text: v.filename })),
        h('td', { class: 'num', text: fmt.bytes(v.size) }),
        h('td', {}, h('div', { class: `prog ${cls}` }, bar, h('b', { text: statusText(v) }))),
        h('td', { class: 'num', text: ACTIVE.has(v.status) ? fmt.speed(v.speed) : '' }),
        h('td', { class: 'num', text: ACTIVE.has(v.status) ? fmt.eta(eta(v)) : '' }),
        h('td', { text: fmt.date(v.completedAt || v.addedAt) })
      );
    })
  );
  $('#empty').hidden = rows.length > 0;
  $$('thead th').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === S.sort.key);
    th.classList.toggle('asc', S.sort.dir > 0);
  });
}

function sideItem(label, filter, count, icon) {
  const active = S.filter.kind === filter.kind && S.filter.id === filter.id;
  return h(
    'li',
    { class: active ? 'active' : '', onClick: () => ((S.filter = filter), render()) },
    icon,
    h('span', { text: label }),
    count != null ? h('span', { class: 'count', text: count }) : null
  );
}

const svg = (d) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  el.append(p);
  return el;
};

function renderSidebar() {
  const all = [...S.items.values()];
  const count = (fn) => all.filter(fn).length;
  $('#filters').replaceChildren(
    sideItem('All downloads', { kind: 'all' }, all.length, svg('M4 6h16M4 12h16M4 18h16')),
    sideItem('Active', { kind: 'active' }, count((v) => ACTIVE.has(v.status)), svg('M12 4v11M7 11l5 5 5-5')),
    sideItem('Unfinished', { kind: 'unfinished' }, count((v) => v.status !== 'completed'), svg('M12 7v5l3 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z')),
    sideItem('Finished', { kind: 'finished' }, count((v) => v.status === 'completed'), svg('M5 12l4 4 10-10'))
  );
  $('#categories').replaceChildren(
    ...(S.settings?.categories || []).map((c) => sideItem(c.name, { kind: 'cat', id: c.id }, count((v) => v.category === c.id), svg('M3 7h6l2 2h10v10H3z')))
  );
  $('#queues').replaceChildren(
    ...S.queues.map((q) => {
      const li = sideItem(q.name, { kind: 'queue', id: q.id }, null, svg('M4 6h10M4 12h10M4 18h6'));
      li.append(h('span', { class: `dot ${q.running ? 'run' : ''}`, title: q.running ? 'Running' : 'Stopped' }));
      return li;
    })
  );
}

function renderStatus() {
  const all = [...S.items.values()];
  const active = all.filter((v) => ACTIVE.has(v.status));
  const speed = active.reduce((n, v) => n + v.speed, 0);
  const s = S.settings || {};
  $('#statusbar').replaceChildren(
    h('span', {}, 'Active: ', h('b', { text: active.length })),
    h('span', {}, 'Speed: ', h('b', { text: fmt.speed(speed) || '0 B/s' })),
    h('span', {}, 'Selected: ', h('b', { text: S.selected.size })),
    h('span', {}, 'Speed limiter: ', h('b', { text: s.speedLimiterOn ? `${s.speedLimitKB} KB/s` : 'off' })),
    S.capture?.error
      ? h('span', {
          class: 'right bad',
          text: `Browser capture off: ${S.capture.error}. Pick another port in Options → Browser capture.`,
        })
      : h('span', { class: 'right', text: `Browser capture on 127.0.0.1:${s.serverPort || ''}` })
  );
}

function renderToolbar() {
  const sel = selectedItems();
  const btn = (act) => $(`.tb[data-act="${act}"]`);
  btn('resume').disabled = !sel.some((v) => v.status !== 'completed' && !ACTIVE.has(v.status));
  btn('stop').disabled = !sel.some((v) => ACTIVE.has(v.status));
  btn('delete').disabled = sel.length === 0;
  btn('limiter').classList.toggle('on', !!S.settings?.speedLimiterOn);
  const qid = currentQueueId();
  btn('startQueue').disabled = queueRunning(qid);
  btn('stopQueue').disabled = !queueRunning(qid);
}

function currentQueueId() {
  return S.filter.kind === 'queue' ? S.filter.id : 'main';
}

function selectedItems() {
  return [...S.selected].map((id) => S.items.get(id)).filter(Boolean);
}

// ---------- details pane ----------

function renderDetails() {
  const pane = $('#details');
  const sel = selectedItems();
  if (sel.length !== 1 || S.detailsClosed) {
    pane.hidden = true;
    return;
  }
  const v = sel[0];
  pane.hidden = false;
  // Keep inputs stable while the user is typing in them.
  if (pane.dataset.id === v.id && pane.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') {
    updateDetailsLive(v);
    return;
  }
  pane.dataset.id = v.id;
  const canvas = h('canvas', { class: 'seg-canvas', id: 'segCanvas' });
  const limitIn = h('input', { type: 'number', min: 0, step: 64, value: Math.round((v.speedLimit || 0) / 1024) });
  limitIn.style.width = '90px';
  const connIn = h('input', { type: 'number', min: 1, max: 32, value: v.connections || S.settings.connections });
  connIn.style.width = '60px';
  pane.replaceChildren(
    h(
      'h3',
      {},
      fileIcon(v),
      h('span', { text: v.filename }),
      h('button', { class: 'icon-btn close', text: '✕', title: 'Hide details', onClick: () => ((S.detailsClosed = true), render()) })
    ),
    canvas,
    h(
      'dl',
      { class: 'kv' },
      h('dt', { text: 'Status' }), h('dd', { id: 'dStatus', text: statusText(v) }),
      h('dt', { text: 'Size' }), h('dd', { id: 'dSize' }),
      h('dt', { text: 'Address' }), h('dd', { text: v.url, title: v.url }),
      h('dt', { text: 'Speed' }), h('dd', { id: 'dSpeed' }),
      h('dt', { text: 'Saved to' }), h('dd', { text: v.dir, title: v.dir }),
      h('dt', { text: 'Time left' }), h('dd', { id: 'dEta' }),
      h('dt', { text: 'Referer' }), h('dd', { text: v.referer || '—', title: v.referer || '' }),
      v.kind === 'media'
        ? [h('dt', { text: 'Source' }), h('dd', { text: `${v.site || 'Video'} via yt-dlp${v.format ? ' · ' + v.format : ''}` })]
        : [h('dt', { text: 'Resume' }), h('dd', { text: v.size < 0 && !v.resumable ? 'Unknown' : v.resumable ? 'Supported' : 'Not supported' })],
      h('dt', { text: 'Description' }), h('dd', { text: v.description || '—' }),
      h('dt', { text: 'Connections' }), h('dd', { id: 'dConn' })
    ),
    h('div', { id: 'connTable' }),
    h(
      'div',
      { class: 'actions' },
      h('label', { class: 'check' }, 'Max connections', connIn),
      h('label', { class: 'check' }, 'Speed limit (KB/s, 0 = none)', limitIn),
      h('button', {
        class: 'btn small',
        text: 'Apply',
        onClick: async () => {
          await api.call('setItem', v.id, { connections: Math.max(1, +connIn.value || 1), speedLimitKB: Math.max(0, +limitIn.value || 0) });
          toast('Saved. Connection count applies from the next resume.', 'ok');
        },
      }),
      v.status === 'completed'
        ? [
            h('button', { class: 'btn small primary', text: 'Open', onClick: () => api.call('openFile', v.id) }),
            h('button', { class: 'btn small', text: 'Open folder', onClick: () => api.call('showInFolder', v.id) }),
          ]
        : h('button', { class: 'btn small', text: 'Show folder', onClick: () => api.call('showInFolder', v.id) })
    )
  );
  updateDetailsLive(v);
}

function updateDetailsLive(v) {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set('dStatus', statusText(v));
  set('dSize', v.size > 0 ? `${fmt.bytes(v.downloaded)} of ${fmt.bytes(v.size)}` : fmt.bytes(v.downloaded));
  set('dSpeed', ACTIVE.has(v.status) ? fmt.speed(v.speed) || '—' : '—');
  set('dEta', ACTIVE.has(v.status) ? fmt.eta(eta(v)) || '—' : '—');
  set('dConn', ACTIVE.has(v.status) ? `${v.activeConnections} active of ${v.connections}` : `${v.connections} max`);
  drawSegments(v);
  const segs = v.segments || [];
  const box = document.getElementById('connTable');
  if (!box) return;
  if (!segs.length || v.status === 'completed') return box.replaceChildren();
  box.replaceChildren(
    h(
      'table',
      { class: 'conn-table' },
      h('thead', {}, h('tr', {}, ['N.', 'Starts at', 'Downloaded', 'Left', 'State'].map((t) => h('th', { text: t })))),
      h(
        'tbody',
        {},
        segs.map((s, i) => {
          const left = s.end >= 0 ? Math.max(0, s.end - s.pos + 1) : -1;
          const state = left === 0 ? 'Finished' : s.active ? 'Receiving data…' : 'Idle';
          return h(
            'tr',
            {},
            h('td', { text: i + 1 }),
            h('td', { text: fmt.bytes(s.start) }),
            h('td', { text: fmt.bytes(s.pos - s.start) }),
            h('td', { text: left >= 0 ? fmt.bytes(left) : '?' }),
            h('td', { text: state })
          );
        })
      )
    )
  );
}

// Each connection's range is drawn at its position in the file: done bytes in
// blue, the active edge in bright green, missing bytes left dark.
function drawSegments(v) {
  const c = document.getElementById('segCanvas');
  if (!c) return;
  const dpr = devicePixelRatio || 1;
  const w = c.clientWidth;
  const hgt = c.clientHeight;
  c.width = w * dpr;
  c.height = hgt * dpr;
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = '#262b36';
  g.fillRect(0, 0, w, hgt);
  if (v.status === 'completed') {
    g.fillStyle = '#2f8f62';
    g.fillRect(0, 0, w, hgt);
    return;
  }
  if (v.kind === 'media' && v.size > 0) {
    g.fillStyle = '#2f80ed';
    g.fillRect(0, 0, Math.min(1, v.downloaded / v.size) * w, hgt);
    return;
  }
  if (!(v.size > 0)) {
    g.fillStyle = '#2f80ed';
    g.fillRect(0, 0, ACTIVE.has(v.status) ? w * 0.15 : 0, hgt);
    return;
  }
  for (const s of v.segments || []) {
    const x0 = (s.start / v.size) * w;
    const x1 = (s.pos / v.size) * w;
    const xe = ((s.end + 1) / v.size) * w;
    g.fillStyle = '#2f80ed';
    g.fillRect(x0, 0, Math.max(0, x1 - x0), hgt);
    if (s.active) {
      g.fillStyle = '#3dd68c';
      g.fillRect(Math.max(x0, x1 - 2), 0, 2, hgt);
    }
    g.fillStyle = '#14161b';
    g.fillRect(xe - 0.5, 0, 1, hgt);
  }
}

// ---------- list interaction ----------

$('#rows').addEventListener('mousedown', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const id = tr.dataset.id;
  if (e.button === 2 && S.selected.has(id)) return;
  if (e.shiftKey && S.anchor) {
    const ids = visibleItems().map((v) => v.id);
    const [a, b] = [ids.indexOf(S.anchor), ids.indexOf(id)].sort((x, y) => x - y);
    if (!e.ctrlKey) S.selected.clear();
    ids.slice(a, b + 1).forEach((x) => S.selected.add(x));
  } else if (e.ctrlKey) {
    S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
    S.anchor = id;
  } else {
    S.selected = new Set([id]);
    S.anchor = id;
  }
  S.detailsClosed = false;
  render();
});

$('#tableWrap').addEventListener('mousedown', (e) => {
  if (!e.target.closest('tr') && !e.target.closest('thead')) {
    S.selected.clear();
    render();
  }
});

$('#rows').addEventListener('dblclick', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  const v = S.items.get(tr.dataset.id);
  if (v.status === 'completed') api.call('openFile', v.id);
  else if (!ACTIVE.has(v.status)) api.call('start', [v.id]);
});

$('#rows').addEventListener('contextmenu', (e) => {
  const tr = e.target.closest('tr');
  if (!tr) return;
  e.preventDefault();
  const sel = selectedItems();
  const one = sel.length === 1 ? sel[0] : null;
  const ids = sel.map((v) => v.id);
  const moveTo = S.queues.map((q) => ({
    label: `Move to queue: ${q.name}`,
    onClick: () => ids.forEach((id) => api.call('setItem', id, { queueId: q.id })),
  }));
  contextMenu(e.clientX, e.clientY, [
    { label: 'Open', disabled: !(one && one.status === 'completed'), onClick: () => api.call('openFile', one.id) },
    { label: 'Open folder', disabled: !one, onClick: () => api.call('showInFolder', one.id) },
    '-',
    { label: 'Resume', onClick: () => act.resume() },
    { label: 'Stop', onClick: () => act.stop() },
    { label: 'Redownload', disabled: !one, onClick: () => api.call('redownload', one.id) },
    '-',
    ...moveTo,
    { label: 'Remove from queues', onClick: () => ids.forEach((id) => api.call('setItem', id, { queueId: null })) },
    '-',
    { label: 'Copy address', onClick: () => api.call('copyText', sel.map((v) => v.url).join('\n')) },
    { label: 'Export selected…', onClick: () => api.call('exportList', ids) },
    { label: 'Properties', disabled: !one, onClick: () => openProperties(one) },
    '-',
    { label: 'Delete', onClick: () => act.delete() },
  ]);
});

$$('thead th').forEach((th) =>
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    S.sort = { key, dir: S.sort.key === key ? -S.sort.dir : key === 'filename' ? 1 : -1 };
    render();
  })
);

$('#search').addEventListener('input', (e) => {
  S.search = e.target.value;
  render();
});

// ---------- toolbar actions ----------

const act = {
  add: () => openAddUrl(),
  batch: () => openBatch(),
  resume: () => api.call('start', selectedItems().filter((v) => v.status !== 'completed').map((v) => v.id)),
  stop: () => api.call('pause', selectedItems().map((v) => v.id)),
  stopAll: () => api.call('pauseAll'),
  async delete() {
    const sel = selectedItems();
    if (!sel.length) return;
    const done = sel.filter((v) => v.status === 'completed').length;
    const delFiles = h('input', { type: 'checkbox' });
    const ok = await confirmBox(
      'Delete downloads',
      `Remove ${sel.length} download(s) from the list? Unfinished parts are deleted.`,
      {
        okLabel: 'Delete',
        danger: true,
        extra: done ? h('label', { class: 'check' }, delFiles, `Also delete ${done} completed file(s) from disk`) : null,
      }
    );
    if (ok) {
      await api.call('remove', sel.map((v) => v.id), { deleteFiles: delFiles.checked });
      S.selected.clear();
      render();
    }
  },
  async deleteCompleted() {
    if (await confirmBox('Clear completed', 'Remove all completed downloads from the list? Files stay on disk.', { okLabel: 'Remove' })) {
      await api.call('removeCompleted');
    }
  },
  startQueue: () => api.call('startQueue', currentQueueId()),
  stopQueue: () => api.call('stopQueue', currentQueueId()),
  scheduler: () => openScheduler(currentQueueId()),
  limiter: () => api.call('updateSettings', { speedLimiterOn: !S.settings.speedLimiterOn }),
  options: () => openOptions(),
};

$$('.tb[data-act]').forEach((b) => b.addEventListener('click', () => act[b.dataset.act]()));

document.addEventListener('keydown', (e) => {
  if ($('#modal-root').children.length) return;
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if (e.ctrlKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    $('#search').focus();
  } else if (e.ctrlKey && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    act.add();
  } else if (typing) {
    if (e.key === 'Escape') document.activeElement.blur();
  } else if (e.key === 'Delete') act.delete();
  else if (e.ctrlKey && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    S.selected = new Set(visibleItems().map((v) => v.id));
    render();
  } else if (e.key === 'Enter') {
    const one = selectedItems()[0];
    if (one?.status === 'completed') api.call('openFile', one.id);
  }
});

// ---------- dialogs ----------

function queueSelect(value = 'main', { allowNone = false } = {}) {
  const sel = h(
    'select',
    {},
    allowNone ? h('option', { value: '', text: '(no queue)' }) : null,
    S.queues.map((q) => h('option', { value: q.id, text: q.name }))
  );
  sel.value = value ?? '';
  return sel;
}

function categorySelect(value) {
  const sel = h('select', {}, S.settings.categories.map((c) => h('option', { value: c.id, text: c.name })));
  sel.value = value || 'general';
  return sel;
}

function catDir(catId) {
  const c = S.settings.categories.find((x) => x.id === catId);
  if (!c || !c.dir) return S.settings.downloadDir;
  return /^([a-z]:[\\/]|\/)/i.test(c.dir) ? c.dir : S.settings.downloadDir.replace(/[\\/]+$/, '') + '\\' + c.dir;
}

function dirPicker(input) {
  return h('button', {
    class: 'btn small',
    text: 'Browse…',
    onClick: async () => {
      const d = await api.call('chooseDir', input.value);
      if (d) {
        input.value = d;
        input.dispatchEvent(new Event('change'));
      }
    },
  });
}

async function openAddUrl(prefill) {
  const url = h('input', { type: 'text', placeholder: 'https://…', value: prefill || (await api.call('readClipboardUrl')) || '' });
  const useAuth = h('input', { type: 'checkbox' });
  const user = h('input', { type: 'text', placeholder: 'Login', disabled: true });
  const pass = h('input', { type: 'password', placeholder: 'Password', disabled: true });
  useAuth.addEventListener('change', () => (user.disabled = pass.disabled = !useAuth.checked));
  modal({
    title: 'Enter new address to download',
    body: h(
      'div',
      { class: 'form' },
      field('Address', url),
      h('span'),
      h('label', { class: 'check' }, useAuth, 'Use authorization'),
      field('Login', h('div', { class: 'row' }, user, pass))
    ),
    buttons: [
      { label: 'Cancel' },
      {
        label: 'OK',
        primary: true,
        onClick: () => {
          const v = url.value.trim();
          if (!/^(https?|ftp):\/\//i.test(v)) {
            toast('Enter an http:// or https:// address', 'error');
            return false;
          }
          if (isVideoPage(v)) openMedia({ url: v, kind: 'page' });
          else openFileInfo({ url: v, auth: useAuth.checked ? { user: user.value, pass: pass.value } : null });
        },
      },
    ],
  });
}

function openFileInfo(input) {
  const s = S.settings;
  const nameIn = h('input', { type: 'text', value: input.filename || '' });
  const catSel = categorySelect(input.category);
  const dirIn = h('input', { type: 'text', value: catDir(catSel.value) });
  const desc = h('textarea', { rows: 2 });
  desc.value = input.description || '';
  const qSel = queueSelect('main');
  const info = h('div', { class: 'hint', text: 'Checking address…' });
  const dupNote = h('div', { class: 'note', hidden: true });
  const edited = { name: !!input.filename, cat: !!input.category, dir: false };
  nameIn.addEventListener('input', () => (edited.name = true));
  dirIn.addEventListener('change', () => (edited.dir = true));
  catSel.addEventListener('change', () => {
    edited.cat = true;
    if (!edited.dir) dirIn.value = catDir(catSel.value);
  });
  const extra = { referer: input.referer, cookies: input.cookies, userAgent: input.userAgent, auth: input.auth };
  let probed = null;

  api
    .call('probe', input.url, extra)
    .then((p) => {
      probed = p;
      if (!edited.name) nameIn.value = p.filename;
      if (!edited.cat) catSel.value = p.category;
      if (!edited.dir) dirIn.value = catDir(catSel.value);
      info.textContent = `${p.size > 0 ? fmt.bytes(p.size) : 'Size unknown'} · ${p.resumable ? 'resume supported' : 'resume not supported'}${p.mime ? ' · ' + p.mime : ''}`;
      if (p.duplicates) {
        dupNote.hidden = false;
        dupNote.textContent = `This address is already in your list ${p.duplicates} time(s). A new copy will get a numbered file name.`;
      }
    })
    .catch((e) => {
      info.className = 'note err';
      info.textContent = `Could not check the address: ${e.message}. You can still add it.`;
    });

  if (!nameIn.value) {
    try {
      nameIn.value = decodeURIComponent(new URL(input.url).pathname.split('/').pop() || '');
    } catch {}
  }

  const submit = (start) => async () => {
    const name = nameIn.value.trim();
    await api.call('add', {
      url: input.url,
      filename: edited.name || input.filename ? name : undefined,
      dir: dirIn.value.trim() || undefined,
      category: catSel.value,
      description: desc.value,
      queueId: start === 'later' ? qSel.value : null,
      start,
      size: probed?.size,
      ...extra,
    });
    if (start === 'later' && s.startQueueOnLater) api.call('startQueue', qSel.value);
  };

  const urlLine = h('input', { type: 'text', value: input.url, readOnly: true });
  modal({
    title: 'Download file info',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      field('URL', urlLine),
      field('Category', catSel),
      field('Save as', nameIn),
      field('Folder', h('div', { class: 'row' }, dirIn, dirPicker(dirIn))),
      field('Description', desc),
      field('Queue', qSel, '“Download later” adds it to this queue'),
      h('div', { class: 'full' }, info),
      h('div', { class: 'full' }, dupNote)
    ),
    footerLeft: input.source === 'browser' ? 'Captured from browser' : input.source === 'clipboard' ? 'Detected in clipboard' : null,
    buttons: [
      { label: 'Cancel' },
      { label: 'Download later', onClick: submit('later') },
      { label: 'Start download', primary: true, onClick: submit('now') },
    ],
  });
}

// Sites whose pages hold a video rather than a file, plus HLS/DASH manifests.
const VIDEO_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|reddit\.com|bilibili\.com|soundcloud\.com)$/i;
function isVideoPage(url) {
  try {
    const u = new URL(url);
    return VIDEO_SITES.test(u.hostname) || /\.(m3u8|mpd)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

function toolProgressText(p) {
  return p.total ? `${fmt.bytes(p.got)} of ${fmt.bytes(p.total)}` : fmt.bytes(p.got);
}

function installButton(name, label, onDone) {
  return h('button', {
    class: 'btn small primary',
    text: label,
    onClick: async (ev) => {
      ev.target.disabled = true;
      try {
        await api.call('installTool', name);
        onDone();
      } catch (err) {
        toast(err.message, 'error');
        ev.target.disabled = false;
      }
    },
  });
}

function openMedia(input) {
  const titleIn = h('input', { type: 'text', value: input.title || '' });
  const qualSel = h('select', { disabled: true }, h('option', { text: 'Looking up…' }));
  const dirIn = h('input', { type: 'text', value: catDir('video') });
  const qSel = queueSelect('main');
  const info = h('div', { class: 'hint' });
  const action = h('div', { class: 'full' });
  let found = null;
  let dirEdited = false;
  dirIn.addEventListener('change', () => (dirEdited = true));
  qualSel.addEventListener('change', () => {
    const o = found?.options[+qualSel.value];
    if (o && !dirEdited) dirIn.value = catDir(o.audio ? 'music' : 'video');
  });

  const lookup = () => {
    info.className = 'hint';
    info.textContent = 'Asking yt-dlp what this address offers…';
    action.replaceChildren();
    api
      .call('mediaInfo', { url: input.url, referer: input.referer, userAgent: input.userAgent, cookieList: input.cookieList })
      .then((m) => {
        found = m;
        titleIn.value = m.title;
        qualSel.replaceChildren(
          ...m.options.map((o, i) =>
            h('option', { value: i, text: `${o.label}${o.size ? ' · ~' + fmt.bytes(o.size) : ''}${o.ext ? ' · ' + o.ext : ''}` })
          )
        );
        qualSel.disabled = !m.options.length;
        const bits = [m.site, m.duration ? fmt.eta(m.duration) : '', m.isLive ? 'live stream: records until you stop it' : ''];
        info.textContent = bits.filter(Boolean).join(' · ');
        if (!m.hasFfmpeg) {
          action.replaceChildren(
            h('div', {
              class: 'note',
              text: 'ffmpeg is not installed, so only qualities that come as one file are listed (usually 720p and below). Install ffmpeg in Options → Video for full quality.',
            })
          );
        }
      })
      .catch((e) => {
        found = null;
        info.className = 'note err';
        if (/not installed/.test(e.message)) {
          info.textContent = 'Video downloads need yt-dlp, a free open-source downloader (about 18 MB).';
          action.replaceChildren(
            h('div', { class: 'row' }, installButton('ytdlp', 'Install yt-dlp', lookup), h('span', { class: 'hint', id: 'toolProg-ytdlp' }))
          );
        } else {
          info.textContent = e.message;
        }
      });
  };
  lookup();

  const submit = (start) => async () => {
    const o = found?.options[+qualSel.value];
    if (!o) {
      toast('Wait until the video has been looked up', 'error');
      return false;
    }
    await api.call('addMedia', {
      url: found.url,
      title: titleIn.value.trim() || found.title,
      format: o.format,
      formatLabel: o.label,
      estimate: o.size,
      audioOnly: !!o.audio,
      videoId: found.id,
      site: found.site,
      dir: dirIn.value.trim() || undefined,
      queueId: start === 'later' ? qSel.value : null,
      start,
      referer: input.referer,
      userAgent: input.userAgent,
      cookieList: input.cookieList,
    });
    if (start === 'later' && S.settings.startQueueOnLater) api.call('startQueue', qSel.value);
  };

  modal({
    title: 'Download video',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      field('Address', h('input', { type: 'text', value: input.url, readOnly: true })),
      field('Title', titleIn),
      field('Quality', qualSel),
      field('Folder', h('div', { class: 'row' }, dirIn, dirPicker(dirIn))),
      field('Queue', qSel, '“Download later” adds it to this queue'),
      h('div', { class: 'full' }, info),
      action
    ),
    footerLeft: input.kind === 'hls' ? 'HLS stream found on the page' : input.kind === 'dash' ? 'DASH stream found on the page' : 'Video page',
    buttons: [
      { label: 'Cancel' },
      { label: 'Download later', onClick: submit('later') },
      { label: 'Start download', primary: true, onClick: submit('now') },
    ],
  });
}

function videoToolsPanel() {
  const box = h('div', { class: 'full', text: 'Checking tools…' });
  const row = (label, t, name, size, extra) =>
    h(
      'div',
      { class: 'tool-row' },
      h('b', { text: label }),
      h('span', { class: t.path ? '' : 'hint', text: t.path ? `${t.version || 'installed'} · ${t.path}` : 'Not found', title: t.path || '' }),
      h('span', { class: 'hint', id: `toolProg-${name}` }),
      t.path
        ? extra || h('span')
        : t.canInstall === false
          ? h('span', { class: 'hint', text: 'Install it with your package manager' })
          : installButton(name, `Install (${size})`, () => refresh())
    );
  const refresh = async () => {
    const t = await api.call('toolsStatus');
    box.replaceChildren(
      row(
        'yt-dlp',
        t.ytdlp,
        'ytdlp',
        '≈18 MB',
        h('button', {
          class: 'btn small',
          text: 'Update',
          onClick: async () => {
            try {
              toast((await api.call('updateYtdlp')) || 'yt-dlp is up to date', 'ok');
              refresh();
            } catch (err) {
              toast(err.message, 'error');
            }
          },
        })
      ),
      row('ffmpeg', t.ffmpeg, 'ffmpeg', '≈200 MB', null)
    );
  };
  refresh();
  return box;
}

function openBatch() {
  const pattern = h('input', { type: 'text', placeholder: 'https://example.com/pictures/img*.jpg' });
  const kind = h('select', {}, h('option', { value: 'numbers', text: 'Numbers' }), h('option', { value: 'letters', text: 'Letters' }));
  const from = h('input', { type: 'text', value: '1' });
  const to = h('input', { type: 'text', value: '10' });
  const width = h('input', { type: 'number', min: 0, max: 10, value: 0 });
  const qSel = queueSelect('main');
  const startNow = h('input', { type: 'checkbox' });
  const preview = h('div', { class: 'hint' });
  const spec = () => ({ pattern: pattern.value.trim(), kind: kind.value, from: from.value, to: to.value, width: +width.value || 0 });
  const update = () => {
    const sp = spec();
    if (!sp.pattern.includes('*')) return (preview.textContent = 'Put one * where the number or letter goes.');
    const fill = (x) => (sp.kind === 'letters' ? String(x) : String(x).padStart(sp.width, '0'));
    const n = sp.kind === 'letters' ? Math.abs(String(sp.to).charCodeAt(0) - String(sp.from).charCodeAt(0)) + 1 : Math.abs(+sp.to - +sp.from) + 1;
    preview.textContent = `${n || 0} files: ${sp.pattern.replace('*', fill(sp.from))} … ${sp.pattern.replace('*', fill(sp.to))}`;
  };
  [pattern, kind, from, to, width].forEach((el) => el.addEventListener('input', update));
  kind.addEventListener('change', () => {
    if (kind.value === 'letters') (from.value = 'a'), (to.value = 'z');
    else (from.value = '1'), (to.value = '10');
    update();
  });
  update();
  modal({
    title: 'Batch download',
    body: [
      h('p', { class: 'hint', text: 'Add a run of sequential files like img001.jpg … img100.jpg. Use * in the address for the changing part.' }),
      h(
        'div',
        { class: 'form' },
        field('Address', pattern),
        field('Replace * with', kind),
        field('From / to', h('div', { class: 'row' }, from, to)),
        field('Wildcard size', width, 'Zero-pad numbers to this many digits (0 = no padding)'),
        field('Queue', qSel),
        h('span'),
        h('label', { class: 'check' }, startNow, 'Start the queue now'),
        h('div', { class: 'full' }, preview)
      ),
    ],
    buttons: [
      { label: 'Cancel' },
      {
        label: 'Add',
        primary: true,
        onClick: async () => {
          const added = await api.call('addBatch', spec(), { queueId: qSel.value });
          toast(`Added ${added.length} files to the queue`, 'ok');
          if (startNow.checked) api.call('startQueue', qSel.value);
        },
      },
    ],
  });
}

function openLinks(payload) {
  const links = (payload.links || []).filter((l) => /^(https?|ftp):/i.test(l.url));
  const filter = h('input', { type: 'text', placeholder: 'Filter by extension or text, e.g. "zip pdf"' });
  filter.style.width = '100%';
  const all = h('input', { type: 'checkbox' });
  const qSel = queueSelect('main');
  const nameOf = (u) => {
    try {
      return decodeURIComponent(new URL(u).pathname.split('/').pop()) || u;
    } catch {
      return u;
    }
  };
  const knownExts = new Set(S.settings.captureExts);
  const rows = links.map((l) => {
    const name = nameOf(l.url);
    const cb = h('input', { type: 'checkbox', checked: knownExts.has(extOf(name)) });
    const tr = h('tr', {}, h('td', {}, cb), h('td', { text: name, title: l.url }), h('td', { text: extOf(name) }), h('td', { text: l.text || '' }));
    return { l, cb, tr, hay: `${name} ${l.url} ${l.text || ''}`.toLowerCase() };
  });
  const count = h('span');
  const updateCount = () => (count.textContent = `${rows.filter((r) => r.cb.checked).length} of ${rows.length} selected`);
  rows.forEach((r) => r.cb.addEventListener('change', updateCount));
  filter.addEventListener('input', () => {
    const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    for (const r of rows) r.tr.hidden = terms.length > 0 && !terms.some((t) => r.hay.includes(t) || extOf(nameOf(r.l.url)) === t);
  });
  all.addEventListener('change', () => {
    for (const r of rows) if (!r.tr.hidden) r.cb.checked = all.checked;
    updateCount();
  });
  updateCount();
  const add = (startQueue) => async () => {
    const chosen = rows.filter((r) => r.cb.checked);
    if (!chosen.length) return toast('Nothing selected', 'error'), false;
    for (const r of chosen) {
      await api.call('add', {
        url: r.l.url,
        description: r.l.text || '',
        referer: payload.referer,
        cookies: payload.cookieMap?.[new URL(r.l.url).host] || '',
        userAgent: payload.userAgent,
        queueId: qSel.value,
        start: 'later',
      });
    }
    toast(`Added ${chosen.length} files`, 'ok');
    if (startQueue) api.call('startQueue', qSel.value);
  };
  modal({
    title: `Download links from ${payload.title || payload.referer || 'page'}`,
    wide: true,
    body: [
      filter,
      h('br'),
      h(
        'div',
        { class: 'list-box' },
        h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, all), h('th', { text: 'File' }), h('th', { text: 'Type' }), h('th', { text: 'Link text' }))), h('tbody', {}, rows.map((r) => r.tr)))
      ),
      h('br'),
      h('div', { class: 'form' }, field('Queue', qSel)),
    ],
    footerLeft: count,
    buttons: [{ label: 'Cancel' }, { label: 'Add to queue', onClick: add(false) }, { label: 'Download now', primary: true, onClick: add(true) }],
  });
}

function openProperties(v) {
  const urlIn = h('input', { type: 'text', value: v.url });
  const refIn = h('input', { type: 'text', value: v.referer || '' });
  const desc = h('textarea', { rows: 3 });
  desc.value = v.description || '';
  modal({
    title: 'File properties',
    wide: true,
    body: h(
      'div',
      { class: 'form' },
      field('File', h('input', { type: 'text', value: v.filename, readOnly: true })),
      field('Saved to', h('input', { type: 'text', value: v.dir, readOnly: true })),
      field('Size', h('span', { text: v.size > 0 ? fmt.bytes(v.size) : 'unknown' })),
      field('Status', h('span', { text: statusText(v) })),
      field('Address', urlIn, 'Change it when a link expired and you have a fresh one for the same file'),
      field('Referer', refIn),
      field('Description', desc),
      field('Last try', h('span', { text: fmt.date(v.lastTry) || '—' }))
    ),
    buttons: [
      { label: 'Cancel' },
      { label: 'Save', primary: true, onClick: () => api.call('setItem', v.id, { url: urlIn.value.trim(), referer: refIn.value.trim(), description: desc.value }) },
    ],
  });
}

function openOptions() {
  const s = structuredClone(S.settings);
  const chk = (key, label) => {
    const cb = h('input', { type: 'checkbox', checked: !!s[key] });
    cb.addEventListener('change', () => (s[key] = cb.checked));
    return h('label', { class: 'check' }, cb, label);
  };
  const num = (key, attrs = {}) => {
    const el = h('input', { type: 'number', value: s[key], ...attrs });
    el.addEventListener('input', () => (s[key] = +el.value));
    return el;
  };
  const txt = (key, join = false) => {
    const el = h('input', { type: 'text', value: join ? s[key].join(' ') : s[key] });
    el.addEventListener('input', () => (s[key] = join ? el.value.split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase()) : el.value));
    return el;
  };

  const dirIn = txt('downloadDir');
  const catBox = h('div');
  const renderCats = () =>
    catBox.replaceChildren(
      h('div', { class: 'cat-row hint' }, h('span', { text: 'Name' }), h('span', { text: 'Extensions' }), h('span', { text: 'Sites (optional, * allowed)' }), h('span', { text: 'Folder' }), h('span')),
      ...s.categories.map((c, i) => {
        const name = h('input', { type: 'text', value: c.name, onInput: (e) => (c.name = e.target.value) });
        const exts = h('input', { type: 'text', value: c.exts.join(' '), onInput: (e) => (c.exts = e.target.value.toLowerCase().split(/[\s,.]+/).filter(Boolean)) });
        const sites = h('input', { type: 'text', value: c.sites.join(' '), onInput: (e) => (c.sites = e.target.value.split(/\s+/).filter(Boolean)) });
        const dir = h('input', { type: 'text', value: c.dir, placeholder: '(download folder)', onInput: (e) => (c.dir = e.target.value) });
        const del =
          c.id === 'general'
            ? h('span')
            : h('button', { class: 'icon-btn', text: '✕', title: 'Remove category', onClick: () => (s.categories.splice(i, 1), renderCats()) });
        if (c.id === 'general') exts.disabled = sites.disabled = true;
        return h('div', { class: 'cat-row' }, name, exts, sites, dir, del);
      }),
      h('button', {
        class: 'btn small',
        text: '+ New category',
        onClick: () => {
          s.categories.push({ id: 'c' + Date.now().toString(36), name: 'New category', exts: [], sites: [], dir: '' });
          renderCats();
        },
      })
    );
  renderCats();

  const tabs = {
    General: h(
      'div',
      {},
      chk('launchOnStartup', 'Launch on system startup (starts in the tray)'),
      chk('closeToTray', 'Closing the window keeps the app running in the tray'),
      chk('clipboardMonitor', 'Watch the clipboard for download links'),
      chk('showAddDialog', 'Show the “Download file info” dialog for captured links'),
      chk('startQueueOnLater', 'Start the queue when a file is added with “Download later”'),
      chk('showCompleteNotice', 'Show a notification when a download completes')
    ),
    Connection: h(
      'div',
      { class: 'form' },
      field('Connections', num('connections', { min: 1, max: 32 }), 'Parallel connections per file when the server supports ranges (1–32)'),
      field('Retries', num('maxRetries', { min: 0, max: 100 }), 'Attempts per connection before the download fails'),
      field('Timeout (s)', num('timeoutSec', { min: 5, max: 600 }))
    ),
    'Save to': h('div', {}, h('div', { class: 'form' }, field('Download folder', h('div', { class: 'row' }, dirIn, dirPicker(dirIn)))), h('br'), h('p', { class: 'hint', text: 'Files are sorted into categories by extension (and optionally by site). Relative folders live inside the download folder.' }), catBox),
    'Browser capture': h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('captureEnabled', 'Take over downloads from the browser extension')),
      field('File types', txt('captureExts', true), 'Extensions the extension hands to Rea DM (space separated)'),
      field('Min size (KB)', num('captureMinSizeKB', { min: 0 }), 'Smaller files stay in the browser (0 = no minimum)'),
      field('Skip sites', txt('captureSkipSites', true), 'Never take over downloads from these hosts (* allowed)'),
      field('Port', num('serverPort', { min: 1024, max: 65535 }), 'Local port the extension talks to (127.0.0.1 only)'),
      field(
        'Extension',
        h('div', { class: 'row' }, h('button', { class: 'btn small', text: 'Open extension folder', onClick: () => api.call('openExtensionDir') }), h('span', { class: 'hint', text: 'chrome://extensions → Developer mode → Load unpacked → pick this folder' }))
      )
    ),
    Video: h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('mediaButton', 'Show a “Download video” button on videos in the browser')),
      h('div', { class: 'full' }, chk('mediaUseCookies', 'Pass browser cookies to yt-dlp (for age-restricted, private or members-only videos)')),
      h('div', {
        class: 'full note',
        text: 'Video pages, YouTube and HLS/DASH streams are downloaded with yt-dlp; ffmpeg joins separate video and audio tracks. Some sites flag accounts used with downloaders, so leave cookies off unless a video needs them. DRM-protected services (Netflix, Disney+, Spotify and similar) are not supported.',
      }),
      videoToolsPanel()
    ),
    'Speed limiter': h(
      'div',
      { class: 'form' },
      h('div', { class: 'full' }, chk('speedLimiterOn', 'Limit the total download speed')),
      field('Maximum (KB/s)', num('speedLimitKB', { min: 1 }), 'Shared by all downloads. Per-file limits are set in the details pane.'),
      h('div', { class: 'full note', text: 'Servers may drop very slow connections; avoid tight limits for servers that cannot resume.' })
    ),
  };
  const content = h('div');
  const tabBar = h('div', { class: 'tabs' });
  const show = (name) => {
    $$('button', tabBar).forEach((b) => b.classList.toggle('active', b.textContent === name));
    content.replaceChildren(tabs[name]);
  };
  Object.keys(tabs).forEach((name) => tabBar.append(h('button', { text: name, onClick: () => show(name) })));
  show('General');
  modal({
    title: 'Options',
    wide: true,
    body: [tabBar, content],
    buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: () => api.call('updateSettings', s) }],
  });
}

function openScheduler(initialId) {
  let current = structuredClone(S.queues.find((q) => q.id === initialId) || S.queues[0]);
  const list = h('div', { class: 'qlist' });
  const editor = h('div');
  const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const renderList = () =>
    list.replaceChildren(
      ...S.queues.map((q) =>
        h(
          'div',
          { class: q.id === current.id ? 'active' : '', onClick: () => ((current = structuredClone(q)), renderAll()) },
          h('span', { class: `dot ${q.running ? 'run' : ''}` }),
          q.name
        )
      )
    );

  const renderEditor = () => {
    const q = current;
    const sc = q.schedule;
    const name = h('input', { type: 'text', value: q.name, onInput: (e) => (q.name = e.target.value) });
    const conc = h('input', { type: 'number', min: 1, max: 16, value: q.concurrent, onInput: (e) => (q.concurrent = +e.target.value) });
    const retry = h('input', { type: 'checkbox', checked: q.retryFailed, onChange: (e) => (q.retryFailed = e.target.checked) });
    const en = h('input', { type: 'checkbox', checked: sc.enabled, onChange: (e) => (sc.enabled = e.target.checked) });
    const start = h('input', { type: 'time', value: sc.start, onInput: (e) => (sc.start = e.target.value) });
    const stop = h('input', { type: 'time', value: sc.stop, onInput: (e) => (sc.stop = e.target.value) });
    const date = h('input', { type: 'date', value: sc.date, onInput: (e) => (sc.date = e.target.value) });
    const days = h(
      'div',
      { class: 'days' },
      DAY.map((d, i) => {
        const cb = h('input', {
          type: 'checkbox',
          checked: sc.days.includes(i),
          onChange: (e) => (sc.days = e.target.checked ? [...new Set([...sc.days, i])] : sc.days.filter((x) => x !== i)),
        });
        return h('label', {}, cb, d);
      })
    );
    const onDone = h(
      'select',
      { onChange: (e) => (q.onDone = e.target.value) },
      h('option', { value: 'none', text: 'Do nothing' }),
      h('option', { value: 'exit', text: 'Exit Rea DM' }),
      h('option', { value: 'sleep', text: 'Put the computer to sleep' }),
      h('option', { value: 'shutdown', text: 'Shut down the computer' })
    );
    onDone.value = q.onDone;
    const files = [...S.items.values()].filter((v) => v.queueId === q.id);
    editor.replaceChildren(
      h(
        'div',
        { class: 'form' },
        field('Queue name', name),
        field('Download', h('div', { class: 'row' }, conc, h('span', { text: 'files at the same time' }))),
        h('span'),
        h('label', { class: 'check' }, retry, 'Retry failed files once per run'),
        h('span'),
        h('label', { class: 'check' }, en, 'Start / stop on a schedule'),
        field('Start at', start),
        field('Stop at', stop, 'Leave empty to run until the queue is empty'),
        field('Days', days),
        field('Only on date', date, 'Optional: a one-time run on this date (overrides days)'),
        field('When done', onDone),
        h('div', { class: 'full hint', text: `${files.length} file(s) in this queue, ${files.filter((v) => v.status !== 'completed').length} unfinished. The app must be running (the tray is enough) for scheduled starts.` })
      )
    );
  };
  const renderAll = () => {
    renderList();
    renderEditor();
  };
  renderAll();
  const save = async () => {
    current = await api.call('saveQueue', current);
    S.queues = await api.call('queues');
    renderAll();
    return current;
  };
  modal({
    title: 'Queues and scheduler',
    wide: true,
    body: h('div', { class: 'split' }, list, editor),
    footerLeft: h(
      'div',
      { class: 'row' },
      h('button', {
        class: 'btn small',
        text: '+ New queue',
        onClick: () => {
          current = { id: '', name: 'New queue', concurrent: 1, retryFailed: true, onDone: 'none', schedule: { enabled: false, start: '02:00', stop: '', days: [0, 1, 2, 3, 4, 5, 6], date: '' } };
          renderAll();
        },
      }),
      ' ',
      h('button', {
        class: 'btn small danger',
        text: 'Delete',
        onClick: async () => {
          if (!current.id || current.id === 'main') return toast('The main queue cannot be deleted', 'error');
          await api.call('deleteQueue', current.id);
          S.queues = await api.call('queues');
          current = structuredClone(S.queues[0]);
          renderAll();
        },
      })
    ),
    buttons: [
      { label: 'Close' },
      { label: 'Stop', onClick: async () => (current.id && (await api.call('stopQueue', current.id)), false) },
      { label: 'Start now', onClick: async () => (await api.call('startQueue', (await save()).id), false) },
      { label: 'Apply', primary: true, onClick: async () => (await save(), toast('Queue saved', 'ok'), false) },
    ],
  });
}

function openPowerCountdown({ action, queue }) {
  let left = 60;
  const big = h('div', { class: 'big-count', text: left });
  const verb = action === 'shutdown' ? 'shut down' : 'go to sleep';
  let done = false;
  const m = modal({
    title: action === 'shutdown' ? 'Shutting down' : 'Going to sleep',
    body: [h('p', { text: `Queue “${queue}” finished. As set in the scheduler, the computer will ${verb} in:` }), big],
    buttons: [{ label: 'Cancel' }, { label: `${action === 'shutdown' ? 'Shut down' : 'Sleep'} now`, danger: true, onClick: () => fire() }],
    onClose: () => clearInterval(t),
  });
  const fire = () => {
    if (done) return;
    done = true;
    api.call('powerAction', action);
  };
  const t = setInterval(() => {
    big.textContent = --left;
    if (left <= 0) {
      clearInterval(t);
      fire();
      m.close();
    }
  }, 1000);
}

// ---------- events from the main process ----------

api.on((name, p) => {
  switch (name) {
    case 'item':
    case 'added':
      S.items.set(p.id, p);
      break;
    case 'removed':
      S.items.delete(p);
      S.selected.delete(p);
      break;
    case 'progress':
      for (const v of p) S.items.set(v.id, v);
      break;
    case 'queues':
      S.queues = p;
      break;
    case 'settings':
      S.settings = p;
      api.call('queues').then((q) => ((S.queues = q), render()));
      break;
    case 'capture':
      openFileInfo(p);
      break;
    case 'links':
      openLinks(p);
      break;
    case 'menu':
      if (act[p]) act[p]();
      break;
    case 'toast':
      toast(p.text, p.kind);
      break;
    case 'media':
      openMedia(p);
      break;
    case 'tools-progress': {
      const el = document.getElementById(`toolProg-${p.name}`);
      if (el) el.textContent = toolProgressText(p);
      return;
    }
    case 'capture-status':
      S.capture = p;
      if (p.error) toast(`Browser capture off: ${p.error}`, 'error');
      break;
    case 'select':
      S.selected = new Set([p]);
      S.detailsClosed = false;
      break;
    case 'power-countdown':
      openPowerCountdown(p);
      break;
  }
  render();
});

addEventListener('resize', () => render());

(async function init() {
  S.settings = await api.call('settings');
  S.capture = await api.call('captureStatus');
  S.queues = await api.call('queues');
  for (const v of await api.call('list')) S.items.set(v.id, v);
  render();
})();
