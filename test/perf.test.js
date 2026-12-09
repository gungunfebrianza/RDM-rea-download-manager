'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { Download, WRITE_BUF_SIZE, MIN_SPLIT } = require('../src/core/download');
const { Limiter } = require('../src/core/limiter');
const { Manager } = require('../src/core/manager');
const { MediaTools } = require('../src/core/media');

// Limiter timers are unref'd so they never keep the app alive on their own. Hold
// the event loop open while this file runs, or Node 22 exits mid-wait and the
// pending tests are cancelled.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-perf-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/file.bin`;
}

const record = (url, dir, extra = {}) => ({
  id: 'p',
  url,
  filename: 'file.bin',
  filenameLocked: true,
  dir,
  connections: 1,
  segments: [],
  status: 'paused',
  ...extra,
});

// ---------- P1: coalesced buffered writes ----------

test('coalesces many small socket chunks into far fewer disk writes with exact integrity', async (t) => {
  const data = crypto.randomBytes(3 * 1024 * 1024 + 777); // > 3 MB
  const chunkSize = 32 * 1024; // ~96 chunks
  const url = await serve(t, (_q, s) => {
    s.writeHead(206, { 'Content-Range': `bytes 0-${data.length - 1}/${data.length}`, 'Content-Length': data.length });
    for (let off = 0; off < data.length; off += chunkSize) {
      s.write(data.subarray(off, Math.min(data.length, off + chunkSize)));
    }
    s.end();
  });

  // Wrap fsp.open to count writev calls on the download's part handle.
  const realOpen = fsp.open;
  let writevCalls = 0;
  fsp.open = async (...args) => {
    const fh = await realOpen(...args);
    const realWritev = fh.writev.bind(fh);
    fh.writev = (...wargs) => {
      writevCalls++;
      return realWritev(...wargs);
    };
    return fh;
  };
  t.after(() => (fsp.open = realOpen));

  const dir = tmp();
  const d = new Download(record(url, dir), { timeout: 5000 });
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'file.bin'))), sha(data));
  assert.ok(MIN_SPLIT >= 2 * WRITE_BUF_SIZE, 'split margin exceeds write buffer');
  assert.ok(writevCalls <= 8, `expected <= 8 coalesced writev calls for 3 MB, got ${writevCalls}`);
});

test('pausing flushes buffered bytes before closing so resume does not re-download them', async (t) => {
  const data = crypto.randomBytes(512 * 1024); // smaller than 1 MB WRITE_BUF_SIZE
  let sentFirst = false;
  let hold;
  const url = await serve(t, (q, s) => {
    const from = +(/bytes=(\d+)/.exec(q.headers.range || '')?.[1] || 0);
    s.writeHead(206, {
      'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}`,
      'Content-Length': data.length - from,
    });
    if (!sentFirst) {
      sentFirst = true;
      s.write(data.subarray(0, 200 * 1024), () => (hold = s));
    } else {
      s.end(data.subarray(from));
    }
  });

  const dir = tmp();
  const d = new Download(record(url, dir), { timeout: 5000 });
  const first = d.start();
  while (!hold) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  d.pause();
  await first;
  assert.equal(d.r.status, 'paused');
  assert.equal(d.r.downloaded, 200 * 1024, 'buffered bytes committed on pause');

  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'file.bin'))), sha(data));
});

test('ENOSPC during a coalesced write fails immediately without retrying', async (t) => {
  const data = crypto.randomBytes(2 * 1024 * 1024);
  let hits = 0;
  const url = await serve(t, (_q, s) => {
    hits++;
    s.writeHead(206, { 'Content-Range': `bytes 0-${data.length - 1}/${data.length}`, 'Content-Length': data.length });
    s.end(data);
  });

  const realOpen = fsp.open;
  fsp.open = async (...args) => {
    const fh = await realOpen(...args);
    fh.writev = async () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    };
    return fh;
  };
  t.after(() => (fsp.open = realOpen));

  const d = new Download(record(url, tmp()), { timeout: 5000, maxRetries: 5 });
  await d.start();
  assert.equal(d.r.status, 'error');
  assert.match(d.r.error, /no space/i);
  assert.equal(hits, 1, 'ENOSPC is fatal and does not retry');
});

// ---------- P5: MediaTools path caching ----------

test('MediaTools caches ffmpeg and ytdlp lookups until clearCache()', (t) => {
  const dir = tmp();
  const win = process.platform === 'win32';
  const ffDir = path.join(dir, 'ffmpeg', 'bin');
  const ffExe = path.join(ffDir, win ? 'ffmpeg.exe' : 'ffmpeg');
  fs.mkdirSync(ffDir, { recursive: true });
  fs.writeFileSync(ffExe, 'stub');

  const tools = new MediaTools(dir);
  let readdirCalls = 0;
  const realReaddir = fs.readdirSync;
  fs.readdirSync = (...a) => {
    readdirCalls++;
    return realReaddir(...a);
  };
  t.after(() => (fs.readdirSync = realReaddir));

  assert.equal(tools.ffmpeg(), ffExe);
  const afterFirst = readdirCalls;
  assert.ok(afterFirst > 0, 'first lookup scanned tools directory');

  // Subsequent calls hit the cache with zero filesystem scans.
  for (let i = 0; i < 10; i++) assert.equal(tools.ffmpeg(), ffExe);
  assert.equal(readdirCalls, afterFirst, 'cached calls do not scan disk');

  // Removing the file stays cached until invalidated, then refreshes.
  fs.rmSync(ffExe);
  assert.equal(tools.ffmpeg(), ffExe);
  tools.clearCache();
  assert.notEqual(tools.ffmpeg(), ffExe);
  assert.ok(readdirCalls > afterFirst, 'clearCache forces a fresh scan');
});

// ---------- P4: async persistence & O(1) path reservation ----------

test('P4: flushAsync writes compact valid JSON and path reservation is indexed O(1)', async (t) => {
  const dataDir = tmp();
  const dlDir = tmp();
  const m = new Manager({ dataDir, downloadDir: dlDir });
  t.after(() => clearTimeout(m._saveTimer));
  const a = m.add({ url: 'https://example.com/same.zip', dir: dlDir });
  const b = m.add({ url: 'https://example.com/other.zip', dir: dlDir });
  assert.equal(m._ctx().isNameTaken(dlDir, 'same.zip', b.id), true);
  assert.equal(m._ctx().isNameTaken(dlDir, 'same.zip', a.id), false);
  assert.equal(m._ctx().isNameTaken(dlDir, 'free.zip', b.id), false);

  await m.flushAsync();
  const raw = fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8');
  assert.ok(!raw.includes('\n'), 'compact JSON has no indentation newlines');
  assert.equal(JSON.parse(raw).length, 2);

  await m.remove([a.id]);
  assert.equal(m._ctx().isNameTaken(dlDir, 'same.zip', b.id), false);
});

// ---------- P6: batched addMany event ----------

test('P6: addMany emits one added-many event instead of N added events', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  let singles = 0;
  let batches = [];
  m.on('added', () => singles++);
  m.on('added-many', (views) => batches.push(views));

  const added = m.addMany(['https://example.com/1.zip', 'https://example.com/2.zip', 'https://example.com/3.zip']);
  assert.equal(added.length, 3);
  assert.equal(singles, 0);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 3);
});

// ---------- P7: content.js skips rAF when page has no videos ----------

test('P7: content script does not schedule rAF on mousemove when page has no <video> elements', () => {
  const docListeners = {};
  let rafCalls = 0;
  const doc = {
    documentElement: { appendChild() {}, children: [] },
    fullscreenElement: null,
    title: 'Plain Page',
    getElementsByTagName: () => [],
    addEventListener: (ev, fn) => (docListeners[ev] = fn),
  };
  const sandbox = {
    window: {},
    document: doc,
    chrome: { runtime: { sendMessage: (_m, cb) => cb({ mediaButton: true }) } },
    addEventListener() {},
    requestAnimationFrame: (cb) => {
      rafCalls++;
      cb();
    },
    setTimeout: () => 1,
    clearTimeout() {},
    Math,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'content.js'), 'utf8'), sandbox);

  for (let i = 0; i < 20; i++) docListeners.mousemove({ clientX: i, clientY: i });
  assert.equal(rafCalls, 0, 'no rAF scheduled when no <video> exists');
});

// ---------- P8: Limiter FIFO queue + immediate wake on abort / setRate(0) ----------

test('P8: Limiter drains waiters in FIFO order and wakes immediately on abort or unlimited rate', async () => {
  const lim = new Limiter(1000); // 1000 B/s
  await lim.take(1000); // drain initial bucket

  const order = [];
  const p1 = lim.take(100).then(() => order.push(1));
  const p2 = lim.take(100).then(() => order.push(2));
  const p3 = lim.take(100).then(() => order.push(3));
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, [1, 2, 3], 'waiters served in FIFO order');

  // Abort wakes immediately without waiting for refill.
  const lim2 = new Limiter(10); // 10 B/s
  await lim2.take(10);
  const ac = new AbortController();
  const t0 = Date.now();
  const waiter = lim2.take(500, ac.signal);
  setTimeout(() => ac.abort(), 20);
  await waiter;
  assert.ok(Date.now() - t0 < 200, 'aborted waiter woke immediately');

  // setRate(0) wakes all queued waiters immediately.
  const lim3 = new Limiter(10);
  await lim3.take(10);
  const t1 = Date.now();
  const w = lim3.take(500);
  setTimeout(() => lim3.setRate(0), 20);
  await w;
  assert.ok(Date.now() - t1 < 200, 'setRate(0) woke waiter immediately');
});

test('P9: bulk item updates emit one batch and keep URL/queue indexes current', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const a = m.add({ url: 'https://example.com/a.zip' });
  const b = m.add({ url: 'https://example.com/b.zip' });
  let batches = 0;
  let singles = 0;
  m.on('items', (items) => {
    batches++;
    assert.equal(items.length, 2);
  });
  m.on('item', () => singles++);

  m.setItems([a.id, b.id], { queueId: 'main', priority: 1 });
  assert.equal(batches, 1);
  assert.equal(singles, 0);
  assert.equal(m._byQueue.get('main').size, 2);
  assert.equal(m.get(a.id).r.priority, 1);

  m.setItem(a.id, { url: 'https://example.com/renamed.zip' });
  assert.equal(m.findByUrl('https://example.com/a.zip').length, 0);
  assert.equal(m.findByUrl('https://example.com/renamed.zip').length, 1);
});

test('P10: queue status reports progress and a future scheduled run', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const q = m.settings.queues[0];
  const future = new Date(Date.now() + 10 * 60 * 1000);
  q.schedule.enabled = true;
  q.schedule.start = `${String(future.getHours()).padStart(2, '0')}:${String(future.getMinutes()).padStart(2, '0')}`;
  q.schedule.days = [future.getDay()];
  m.add({ url: 'https://example.com/a.zip', start: 'later', queueId: q.id });
  const status = m.queueStatus()[0];
  assert.equal(status.stats.total, 1);
  assert.equal(status.stats.completed, 0);
  assert.ok(status.nextRun > Date.now());
});
