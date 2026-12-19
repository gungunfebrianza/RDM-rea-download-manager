'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function sliceBetween(source, startMarker, endMarker) {
  const a = source.indexOf(startMarker);
  const b = source.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `Could not slice between ${startMarker} and ${endMarker}`);
  return source.slice(a, b);
}

test('Phase 4: index.html has grid ARIA, keyboard-focusable headers/splitter, and separate srAnnounce live region', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
  assert.match(html, /<table id="list"[^>]*role="grid"[^>]*aria-multiselectable="true"/);
  assert.match(html, /<th data-sort="filename" tabindex="0">/);
  assert.match(html, /id="detailsSplitter"[^>]*tabindex="0"/);
  assert.match(html, /<footer class="statusbar" id="statusbar"><\/footer>/);
  assert.doesNotMatch(html, /<footer class="statusbar" id="statusbar"[^>]*aria-live/);
  assert.match(html, /<div id="srAnnounce" class="sr-only" aria-live="polite" aria-atomic="true"><\/div>/);
  assert.match(html, /data-act="palette"/);
});

test('Phase 4: upgraded search supports quoted phrases, negation, tag:, and added:today/week', () => {
  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
  const script = [
    'const extOf = (name) => ((/\\.([a-z0-9]{1,6})$/i.exec(name || "") || [])[1] || "").toLowerCase();',
    'const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };',
    'const S = { queues: [{ id: "main", name: "Main queue" }], settings: { categories: [{ id: "video", name: "Video" }] } };',
    sliceBetween(appSrc, 'function ensureSearchIndex(v)', 'function syncQueueIndex('),
    sliceBetween(appSrc, 'function parseSizeFilter(raw)', 'function visibleItems()'),
    '({ parseSearch, matchesSearch })',
  ].join('\n');
  const { parseSearch, matchesSearch } = vm.runInNewContext(script, { URL, Date });

  const now = Date.now();
  const a = {
    id: '1',
    filename: 'Ubuntu 24.04 Desktop.iso',
    url: 'https://releases.ubuntu.com/24.04/ubuntu.iso',
    status: 'downloading',
    size: 5_000_000_000,
    tags: ['linux', 'iso'],
    addedAt: now - 1000,
    queueId: 'main',
    category: 'programs',
  };
  const b = {
    id: '2',
    filename: 'old-archive.zip',
    url: 'https://cdn.example.com/old-archive.zip',
    status: 'completed',
    size: 1_000_000,
    tags: ['archive'],
    addedAt: now - 15 * 86400000,
    queueId: 'main',
    category: 'compressed',
  };

  // Quoted phrase
  const pPhrase = parseSearch('"ubuntu 24.04"');
  assert.equal(matchesSearch(a, pPhrase), true);
  assert.equal(matchesSearch(b, pPhrase), false);

  // Negation on status and text
  const pNeg = parseSearch('-status:completed -ext:zip');
  assert.equal(matchesSearch(a, pNeg), true);
  assert.equal(matchesSearch(b, pNeg), false);

  // Tag filter + negated tag
  const pTag = parseSearch('tag:linux -tag:archive');
  assert.equal(matchesSearch(a, pTag), true);
  assert.equal(matchesSearch(b, pTag), false);

  // Date filter added:today and added:week
  assert.equal(matchesSearch(a, parseSearch('added:today')), true);
  assert.equal(matchesSearch(b, parseSearch('added:today')), false);
  assert.equal(matchesSearch(b, parseSearch('added:week')), false);
  assert.equal(matchesSearch(b, parseSearch('added:month')), true);
});

test('Phase 4: ui.js modalStack closes only topmost modal on Escape and field() binds label for/id', async () => {
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'ui.js'), 'utf8');

  class FakeEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attrs = {};
      this.children = [];
      this.listeners = {};
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.style = {};
      this.parent = null;
      this.disabled = false;
    }
    get isConnected() {
      return this.parent !== null || this === doc.body;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
    }
    getAttribute(k) {
      return this.attrs[k];
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n instanceof FakeEl) {
          n.parent = this;
          this.children.push(n);
        }
      }
    }
    remove() {
      if (!this.parent) return;
      const i = this.parent.children.indexOf(this);
      if (i >= 0) this.parent.children.splice(i, 1);
      this.parent = null;
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] ||= []).push(fn);
    }
    focus() {
      doc.activeElement = this;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
          if (sel.includes('input') && c.tagName === 'INPUT') out.push(c);
          if (sel.includes('.btn.primary') && c.className.includes('primary')) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  const root = new FakeEl('div');
  const ctx = new FakeEl('div');
  const docListeners = [];
  const doc = {
    body: new FakeEl('body'),
    activeElement: null,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ text: t }),
    querySelector: (sel) => (sel === '#modal-root' ? root : sel === '#ctx' ? ctx : null),
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      if (ev === 'keydown') docListeners.push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (ev === 'keydown') {
        const i = docListeners.indexOf(fn);
        if (i >= 0) docListeners.splice(i, 1);
      }
    },
  };
  root.parent = doc.body;
  ctx.parent = doc.body;

  const sandbox = {
    document: doc,
    Node: FakeEl,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    innerWidth: 1280,
    innerHeight: 800,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Promise,
  };
  vm.runInNewContext(uiSrc + '\n;globalThis.__exp = { modal, field, h };', sandbox);
  const { modal, field, h } = sandbox.__exp;

  // 1. field() binds label[for] to auto-generated input id
  const inp = h('input', { type: 'text' });
  const [lbl] = field('Proxy host', inp);
  assert.ok(inp.id && inp.id.startsWith('fld-'), 'input should get auto id');
  assert.equal(lbl.getAttribute('for'), inp.id, 'label for should match input id');

  // 2. Nested modal Escape closes ONLY top modal
  let firstClosed = false;
  let secondClosed = false;
  modal({ title: 'Parent', body: h('div'), onClose: () => (firstClosed = true) });
  modal({ title: 'Child', body: h('div'), onClose: () => (secondClosed = true) });
  assert.equal(root.children.length, 2);

  const esc = { key: 'Escape', preventDefault() {}, stopPropagation() {}, target: { tagName: 'DIV' } };
  for (const fn of [...docListeners]) fn(esc);
  await new Promise((r) => setImmediate(r));

  assert.equal(secondClosed, true, 'topmost modal should close on Escape');
  assert.equal(firstClosed, false, 'parent modal must remain open');
  assert.equal(root.children.length, 1);
});
