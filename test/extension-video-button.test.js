'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Drive the real hover/click handlers with a worker that can lose its reply.
function videoButton() {
  const listeners = {};
  const timers = new Map();
  const requests = [];
  const elements = [];
  let nextTimer = 0;
  const doc = { title: 'Player', fullscreenElement: null };
  function element(tag) {
    const el = {
      tagName: tag.toUpperCase(), style: {}, children: [], attributes: {}, events: {}, span: { textContent: '' },
      get isConnected() {
        for (let p = this; p; p = p.parentNode) if (p === doc.documentElement) return true;
        return false;
      },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      append(...children) { children.forEach((child) => this.appendChild(child)); },
      attachShadow() { return element('#shadow'); },
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      addEventListener(event, fn) { this.events[event] = fn; },
      querySelector() { return this.span; },
    };
    elements.push(el);
    return el;
  }
  const video = {
    isConnected: true, currentSrc: 'https://cdn.example/video.mp4',
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360 }),
  };
  Object.assign(doc, {
    documentElement: element('html'), createElement: element,
    getElementsByTagName: () => [video],
    addEventListener: (event, fn) => (listeners[event] = fn),
  });
  const runtime = {
    sendMessage(msg, reply) {
      if (msg.type === 'contentConfig') return reply({ mediaButton: true });
      if (msg.type === 'tabMedia') return reply({ ok: true, items: [] });
      requests.push({ msg, reply });
    },
  };
  const sandbox = {
    window: {}, document: doc, chrome: { runtime }, addEventListener() {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    getComputedStyle: () => ({ backgroundColor: 'rgb(255,255,255)' }),
    matchMedia: () => ({ matches: false }),
  };
  const runTimers = (ms) => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms !== ms) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8'), sandbox);
  listeners.mousemove({ clientX: 50, clientY: 50 });
  runTimers(250);
  const button = elements.find((el) => el.className === 'main');
  const click = () => button.events.click({ preventDefault() {}, stopPropagation() {} });
  return { button, click, requests, runtime, runTimers, timers };
}

test('video button recovers from a lost worker reply and ignores late replies across retries', () => {
  const ui = videoButton();
  ui.click();
  assert.match(ui.button.span.textContent, /Sending/);
  assert.equal(ui.button.attributes['aria-busy'], 'true');
  ui.runTimers(60000);
  assert.match(ui.button.span.textContent, /No reply/);
  assert.equal(ui.button.attributes['aria-busy'], undefined);
  ui.runTimers(4000);
  ui.click();
  assert.equal(ui.requests.length, 2, 'button accepts another click after recovery');
  ui.requests[0].reply({ ok: true });
  assert.match(ui.button.span.textContent, /Sending/, 'old reply must not finish the new request');
  ui.requests[1].reply({ ok: true });
  assert.equal(ui.button.span.textContent, 'Sent to Rea DM');
  assert.equal([...ui.timers.values()].some((timer) => timer.ms === 60000), false);
});

test('video button reports the worker transport error and clears its watchdog on a reply', () => {
  const ui = videoButton();
  ui.click();
  ui.runtime.lastError = { message: 'The message port closed before a response was received.' };
  ui.requests[0].reply();
  delete ui.runtime.lastError;
  assert.match(ui.button.span.textContent, /message port closed/);
  assert.equal(ui.button.attributes['aria-busy'], undefined);
  ui.runTimers(60000);
  assert.match(ui.button.span.textContent, /message port closed/, 'cleared watchdog cannot overwrite the error');
});
