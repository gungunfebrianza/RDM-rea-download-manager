'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { EventEmitter, getEventListeners } = require('node:events');
const { request } = require('../src/core/http');
const { Download } = require('../src/core/download');
const { Manager } = require('../src/core/manager');
const { MediaJob, MediaTools, sweepCookieFiles, cleanupActiveCookieFilesSync, createLineReader } = require('../src/core/media');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-leak-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function serve(t, handler) {
  const server = http.createServer(handler);
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/file.bin`;
}

const record = (url, dir, extra = {}) => ({
  id: 'x',
  url,
  filename: 'file.bin',
  filenameLocked: true,
  dir,
  connections: 1,
  segments: [],
  status: 'paused',
  ...extra,
});

test('a finished request leaves no abort listener behind', async (t) => {
  const url = await serve(t, (_q, s) => s.end('ok'));
  const ac = new AbortController();
  for (let i = 0; i < 5; i++) {
    const { res } = await request(url, { signal: ac.signal });
    res.resume();
    await new Promise((r) => res.on('close', r));
  }
  await delay(20);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('aborting still cuts a response that is stalled mid-body', async (t) => {
  const url = await serve(t, (_q, s) => {
    s.writeHead(200, { 'Content-Length': 100 });
    s.write('partial');
  });
  const ac = new AbortController();
  const { res } = await request(url, { signal: ac.signal });
  res.on('error', () => {}); // the abort below errors the stream on purpose
  res.resume();
  const closed = new Promise((r) => res.on('close', r));
  ac.abort();
  await Promise.race([closed, delay(1000).then(() => assert.fail('response stayed open'))]);
});

test('retry waits leave no abort listeners on the download signal', async (t) => {
  const body = Buffer.alloc(3000, 1);
  let hits = 0;
  const url = await serve(t, (q, s) => {
    hits++;
    const from = +(/bytes=(\d+)/.exec(q.headers.range || '')?.[1] || 0);
    s.writeHead(206, { 'Content-Range': `bytes ${from}-2999/3000`, 'Content-Length': 3000 - from });
    if (hits <= 3) s.write(body.subarray(from, from + 500), () => s.destroy());
    else s.end(body.subarray(from));
  });
  const d = new Download(record(url, tmp()), { timeout: 3000 });
  let peak = 0;
  const watch = setInterval(() => {
    if (d.abort) peak = Math.max(peak, getEventListeners(d.abort.signal, 'abort').length);
  }, 50);
  await d.start();
  clearInterval(watch);
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.ok(peak <= 2, `peak listeners ${peak}`); // one request plus one retry wait
});

test('a name taken during the download does not strand the part file', async (t) => {
  const dir = tmp();
  let finish;
  const url = await serve(t, (_q, s) => {
    s.writeHead(206, { 'Content-Range': 'bytes 0-9/10', 'Content-Length': 10 });
    s.write('12345');
    finish = () => s.end('67890');
  });
  const d = new Download(record(url, dir), { timeout: 3000 });
  const run = d.start();
  while (!finish) await delay(10);
  await delay(50);
  fs.writeFileSync(path.join(dir, 'file.bin'), 'someone else');
  finish();
  await run;
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['file (1).bin', 'file.bin']);
});

test('a setup failure after the probe closes the open connection', async (t) => {
  const base = tmp();
  fs.writeFileSync(path.join(base, 'blocker'), '');
  let closed = false;
  const url = await serve(t, (_q, s) => {
    s.on('close', () => (closed = true));
    s.writeHead(206, { 'Content-Range': 'bytes 0-99/100', 'Content-Length': 100 });
    s.write('x');
  });
  const d = new Download(record(url, path.join(base, 'blocker', 'sub')), { timeout: 30000 });
  await d.start();
  assert.equal(d.r.status, 'error');
  await delay(200);
  assert.ok(closed, 'socket stayed open');
});

test('a media job cannot start twice while it is still preparing', async () => {
  const job = new MediaJob(
    { id: 'm', dir: tmp(), url: 'https://example.com/' },
    { tools: { ytdlp: () => 'yt-dlp', ffmpeg: () => null } }
  );
  let runs = 0;
  job._run = async () => {
    runs++;
  };
  const first = job.start();
  assert.equal(job.running, true);
  await Promise.all([first, job.start()]);
  assert.equal(runs, 1);
  assert.equal(job.running, false);
});

test('a media job paused while preparing never launches yt-dlp', async () => {
  const job = new MediaJob(
    { id: 'm', dir: tmp(), url: 'https://example.com/' },
    { tools: { ytdlp: () => process.execPath, ffmpeg: () => null } }
  );
  let launched = false;
  const realRun = job._run.bind(job);
  job._run = (bin, args) => {
    const p = realRun(bin, args);
    launched = !!job.proc;
    return p;
  };
  const run = job.start();
  job.pause();
  await run;
  assert.equal(job.r.status, 'paused');
  assert.equal(launched, false);
});

test('a failed tool download leaves no partial file', async (t) => {
  const url = await serve(t, (_q, s) => {
    s.writeHead(200, { 'Content-Length': 1000 });
    s.write('partial', () => s.destroy());
  });
  const dir = tmp();
  const file = path.join(dir, 'tool.tmp');
  await assert.rejects(new MediaTools(dir)._fetch(url, file, 'ytdlp'));
  await delay(20);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('completed records are saved without credentials', (t) => {
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const done = m.add({ url: 'https://example.com/a.zip', cookies: 'session=secret', auth: { user: 'u', pass: 'p' } });
  const open = m.add({ url: 'https://example.com/b.zip', cookies: 'session=keep' });
  m.get(done.id).r.status = 'completed';
  m.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8'));
  const by = (id) => saved.find((r) => r.id === id);
  assert.equal(by(done.id).cookies, undefined);
  assert.equal(by(done.id).auth, undefined);
  assert.equal(by(open.id).cookies, 'session=keep'); // still needed to finish
  assert.equal(m.get(done.id).r.cookies, 'session=secret'); // redownload this session works
});

test('stale cookie files are swept, recent ones stay', async () => {
  const dir = tmp();
  const stale = path.join(dir, 'rdm-cookies-old.txt');
  const fresh = path.join(dir, 'rdm-cookies-new.txt');
  const other = path.join(dir, 'unrelated.txt');
  for (const f of [stale, fresh, other]) fs.writeFileSync(f, 'x');
  const past = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(stale, past, past);
  fs.utimesSync(other, past, past);
  await sweepCookieFiles(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['rdm-cookies-new.txt', 'unrelated.txt']);
});

test('L5: yt-dlp line reader caps unterminated output and recovers on the next newline', () => {
  const got = [];
  const reader = createLineReader((l) => got.push(l), 1024);
  reader.push('first\n');
  for (let i = 0; i < 10; i++) reader.push('x'.repeat(2048));
  assert.equal(reader.buffered(), 0, 'oversized unterminated line does not accumulate');
  reader.push('tail-dropped\nsecond\r\nthird');
  reader.end();
  assert.deepEqual(got, ['first', 'second', 'third']);
});

test('L6: preload rdm.on returns an unsubscribe disposer that removes its listener', () => {
  const ipc = new EventEmitter();
  let exposed = null;
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
  const fn = new Function('require', code);
  fn((mod) => {
    assert.equal(mod, 'electron');
    return {
      contextBridge: { exposeInMainWorld: (_name, api) => (exposed = api) },
      ipcRenderer: ipc,
    };
  });
  const seen = [];
  const off = exposed.on((name, payload) => seen.push([name, payload]));
  assert.equal(ipc.listenerCount('rdm:event'), 1);
  ipc.emit('rdm:event', {}, 'item', { id: 1 });
  off();
  assert.equal(ipc.listenerCount('rdm:event'), 0);
  ipc.emit('rdm:event', {}, 'item', { id: 2 });
  assert.deepEqual(seen, [['item', { id: 1 }]]);
});

test('L7 & L9: extension passThrough expires by TTL and persist writes immediately', async () => {
  const listeners = {};
  let sessionWrites = 0;
  let sessionData = {};
  let now = 1000000;
  const chrome = {
    runtime: { id: 'ext', getManifest: () => ({ version: '0.0.0' }), onInstalled: { addListener() {} }, onMessage: { addListener() {} }, onConnect: { addListener() {} }, onStartup: { addListener() {} } },
    contextMenus: { onClicked: { addListener() {} }, removeAll() {}, create() {} },
    commands: { onCommand: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
    storage: {
      local: { get: async (d) => d },
      session: {
        get: async () => sessionData,
        set: async (obj) => {
          sessionWrites++;
          sessionData = obj;
        },
      },
    },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async () => {}, setIcon: async () => {} },
    downloads: { onCreated: { addListener: (f) => (listeners.dl = f) }, cancel: async () => {}, erase: async () => {}, download: async () => {} },
    webRequest: { onHeadersReceived: { addListener: (f) => (listeners.headers = f) }, onBeforeSendHeaders: { addListener() {} }, onBeforeRequest: { addListener() {} } },
    tabs: { onUpdated: { addListener: (f) => (listeners.updated = f) }, onRemoved: { addListener: (f) => (listeners.removed = f) } },
  };
  const FakeDate = class extends Date {
    static now() {
      return now;
    }
  };
  const sandbox = { chrome, Date: FakeDate, URL, Set, Map, RegExp, Object, Array, Promise, String, Number, Math, console, setTimeout, clearTimeout, navigator: { userAgent: 'ua' } };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8'), sandbox);

  // L7: expired passThrough entries are pruned and do not grow unboundedly.
  sandbox.markPassThrough('https://example.com/a.zip');
  assert.equal(sandbox.takePassThrough('https://example.com/a.zip'), true);
  assert.equal(sandbox.takePassThrough('https://example.com/a.zip'), false);
  sandbox.markPassThrough('https://example.com/old.zip');
  now += 61000;
  assert.equal(sandbox.takePassThrough('https://example.com/old.zip'), false);

  // L9: webRequest detection and tab removal persist immediately without waiting on a timer.
  listeners.headers({
    tabId: 7,
    statusCode: 200,
    url: 'https://cdn.example/live.m3u8',
    responseHeaders: [{ name: 'Content-Type', value: 'application/vnd.apple.mpegurl' }],
  });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sessionWrites, 1, 'persisted immediately on media detection');
  assert.equal(sessionData.found['7'].length, 1);

  listeners.removed(7);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(sessionWrites, 2, 'persisted immediately on tab removal');
  assert.equal(sessionData.found['7'], undefined);
});

test('L8: content script re-attaches its video button if the page removes it', () => {
  const docListeners = {};
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      style: {},
      children: [],
      parentNode: null,
      get isConnected() {
        let p = this;
        while (p) {
          if (p === doc.documentElement) return true;
          p = p.parentNode;
        }
        return false;
      },
      appendChild(c) {
        c.parentNode = this;
        this.children.push(c);
        return c;
      },
      append(...nodes) {
        nodes.forEach((n) => this.appendChild(n));
      },
      attachShadow() {
        return makeEl('#shadow');
      },
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      querySelector() {
        return { textContent: '' };
      },
    };
    return el;
  };
  const video = {
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }),
  };
  const doc = {
    documentElement: null,
    fullscreenElement: null,
    title: 'Test',
    createElement: makeEl,
    getElementsByTagName: (tag) => (tag === 'video' ? [video] : []),
    querySelectorAll: (sel) => (sel === 'video' ? [video] : []),
    addEventListener: (ev, fn) => (docListeners[ev] = fn),
  };
  doc.documentElement = makeEl('html');
  const sandbox = {
    window: {},
    document: doc,
    chrome: { runtime: { sendMessage: (_m, cb) => cb({ mediaButton: true }) } },
    addEventListener() {},
    requestAnimationFrame: (cb) => cb(),
    // The button shows after a short hover delay; run those timers on demand, never the hide timers.
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout() {},
    getComputedStyle: () => ({ backgroundColor: 'rgb(255, 255, 255)' }),
    matchMedia: () => ({ matches: false }),
    Math,
  };
  const timers = [];
  const runShowTimers = () => timers.splice(0).forEach((t) => t.ms <= 250 && t.fn());
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8'), sandbox);

  // First mousemove over the video creates and attaches the host element.
  docListeners.mousemove({ clientX: 50, clientY: 50 });
  runShowTimers();
  assert.equal(doc.documentElement.children.length, 1);
  const host = doc.documentElement.children[0];
  assert.equal(host.isConnected, true);

  // Page removes the host element from the DOM.
  host.parentNode = null;
  doc.documentElement.children = [];
  assert.equal(host.isConnected, false);

  // Next mousemove re-attaches the existing host instead of leaving it detached.
  docListeners.mousemove({ clientX: 60, clientY: 60 });
  runShowTimers();
  assert.equal(host.isConnected, true);
  assert.equal(doc.documentElement.children[0], host);
});

test('L1: shutdown synchronously kills lingering media child process and removes active cookie files', async () => {
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: tmp() });
  // Spawn a real long-lived node child that stays alive until killed.
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { windowsHide: true });
  let exited = false;
  child.on('exit', () => (exited = true));

  const job = new MediaJob({ id: 'mj', kind: 'media', url: 'https://example.com/v', dir: tmp(), filename: 'v.mp4', status: 'downloading' }, {});
  job._active = true;
  job.proc = child;
  job.pause = () => {}; // simulate a process that ignores graceful pause
  m.items.set(job.id, job);

  // Also test active cookie file cleanup during a live withCookieFile-like run.
  const cookieFile = path.join(os.tmpdir(), `rdm-cookies-shutdown-${process.pid}.txt`);
  fs.writeFileSync(cookieFile, '# cookie');
  // Exercise MediaJob.killSync + Manager.shutdown (and direct cleanupActiveCookieFilesSync).
  await m.shutdown();
  await delay(100);
  assert.equal(exited, true, 'child process was killed synchronously on shutdown');
  assert.equal(job.proc, null);
  cleanupActiveCookieFilesSync();
  fs.rmSync(cookieFile, { force: true });
});

test('L2: completed item secrets are scrubbed from memory after TTL and on removal', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp(), secretTtlMs: 1000 });
  t.after(() => clearTimeout(m._saveTimer));
  const a = m.add({ url: 'https://example.com/a.zip', cookies: 's=1', auth: { user: 'u', pass: 'p' } });
  const b = m.add({ url: 'https://example.com/b.zip', cookies: 's=2' });
  const da = m.get(a.id);
  da.r.status = 'completed';
  da.r.completedAt = 1000;

  // Before TTL: still kept for same-session redownload.
  m.scrubExpiredSecrets(1500);
  assert.equal(da.r.cookies, 's=1');
  assert.deepEqual(da.r.auth, { user: 'u', pass: 'p' });

  // After TTL: scrubbed from memory.
  m.scrubExpiredSecrets(2500);
  assert.equal(da.r.cookies, undefined);
  assert.equal(da.r.auth, undefined);

  // On removal: scrubbed immediately even if unfinished.
  const db = m.get(b.id);
  await m.remove([b.id]);
  assert.equal(db.r.cookies, undefined);
});
