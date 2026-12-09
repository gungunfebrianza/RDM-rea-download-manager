'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Manager } = require('../src/core/manager');
const { expandBatch, pickCategory, DEFAULT_CATEGORIES } = require('../src/core/rules');
const { filenameFromDisposition } = require('../src/core/http');

const DATA = crypto.randomBytes(12 * 1024 * 1024 + 12345);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function startServer() {
  const stats = { rangeRequests: 0, maxParallel: 0, open: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/redirect') {
      res.writeHead(302, { Location: '/files/data.bin?slow' });
      return res.end();
    }
    if (u.pathname === '/missing') {
      res.writeHead(404);
      return res.end();
    }
    const ranged = u.pathname !== '/norange/data.bin';
    let start = 0;
    let end = DATA.length - 1;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (u.pathname === '/cd') headers['Content-Disposition'] = 'attachment; filename="report final.pdf"';
    if (ranged && m) {
      start = +m[1];
      if (m[2]) end = +m[2];
      stats.rangeRequests++;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${DATA.length}`, 'Content-Length': end - start + 1 });
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': DATA.length });
    }
    stats.open++;
    stats.maxParallel = Math.max(stats.maxParallel, stats.open);
    res.on('close', () => stats.open--);
    // Send in slices with a small delay so several connections overlap.
    let pos = start;
    const pump = () => {
      if (res.destroyed) return;
      if (pos > end) return res.end();
      const slow = u.searchParams.has('slow');
      const next = Math.min(end + 1, pos + (slow ? 64 : 256) * 1024);
      const ok = res.write(DATA.subarray(pos, next));
      pos = next;
      // A 64 KB write always exceeds the 16 KB high-water mark, so the delay must
      // also follow 'drain' or a fast machine reads the "slow" file in one burst.
      const wait = () => setTimeout(pump, slow ? 20 : 2);
      if (ok) wait();
      else res.once('drain', slow ? wait : pump);
    };
    pump();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, stats, base: `http://127.0.0.1:${server.address().port}` })));
}

function waitFor(mgr, id, status, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer);
      mgr.off('item', on);
      fn(value);
    };
    const on = (v) => {
      if (v.id !== id) return;
      if (v.status === status) finish(resolve, v);
      else if (v.status === 'error' && status !== 'error') finish(reject, new Error(v.error));
    };
    // Fail (and drop the listener) instead of hanging the whole run.
    const timer = setTimeout(() => finish(reject, new Error(`timed out waiting for ${status}`)), timeoutMs);
    mgr.on('item', on);
  });
}

function newManager() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-test-'));
  const mgr = new Manager({ dataDir: path.join(root, 'data'), downloadDir: path.join(root, 'dl') });
  mgr.load();
  return { mgr, root };
}

test('segmented download, pause, resume, integrity', async (t) => {
  const { server, stats, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });

  const v = mgr.add({ url: `${base}/redirect`, start: 'now', connections: 6 });
  // Let it get going, then pause mid-way.
  while (mgr.get(v.id).r.downloaded < 2 * 1024 * 1024) await new Promise((r) => setTimeout(r, 20));
  const paused = waitFor(mgr, v.id, 'paused');
  mgr.pause(v.id);
  const pv = await paused;
  assert.ok(pv.downloaded > 0 && pv.downloaded < DATA.length, `partial bytes ${pv.downloaded}`);
  assert.ok(pv.segments.length > 1, 'file was split into several ranges');

  const done = waitFor(mgr, v.id, 'completed');
  mgr.start(v.id);
  const dv = await done;
  const file = path.join(dv.dir, dv.filename);
  assert.strictEqual(dv.filename, 'data.bin');
  assert.strictEqual(sha(fs.readFileSync(file)), sha(DATA));
  assert.ok(stats.maxParallel >= 3, `parallel connections: ${stats.maxParallel}`);
});

test('server without range support falls back to one connection', async (t) => {
  const { server, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });
  const v = mgr.add({ url: `${base}/norange/data.bin`, start: 'now' });
  const dv = await waitFor(mgr, v.id, 'completed');
  assert.strictEqual(dv.resumable, false);
  assert.strictEqual(sha(fs.readFileSync(path.join(dv.dir, dv.filename))), sha(DATA));
});

test('content-disposition name, category folder, unique names', async (t) => {
  const { server, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });
  const a = mgr.add({ url: `${base}/cd`, start: 'now', category: 'documents' });
  const da = await waitFor(mgr, a.id, 'completed');
  assert.strictEqual(da.filename, 'report final.pdf');
  assert.ok(da.dir.endsWith('Documents'));
  const b = mgr.add({ url: `${base}/cd`, start: 'now', category: 'documents' });
  const db = await waitFor(mgr, b.id, 'completed');
  assert.strictEqual(db.filename, 'report final (1).pdf');
  // No category given and no extension in the URL: picked from the server's name.
  const c = mgr.add({ url: `${base}/cd`, start: 'now' });
  assert.strictEqual(c.category, 'general');
  const dc = await waitFor(mgr, c.id, 'completed');
  assert.strictEqual(dc.category, 'documents');
  assert.strictEqual(dc.filename, 'report final (2).pdf');
  assert.ok(fs.existsSync(path.join(dc.dir, dc.filename)) && dc.dir.endsWith('Documents'));
});

test('404 fails without endless retries', async (t) => {
  const { server, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });
  const v = mgr.add({ url: `${base}/missing`, start: 'now' });
  const ev = await waitFor(mgr, v.id, 'error');
  assert.match(ev.error, /404/);
});

test('queue runs files N at a time and reports completion', async (t) => {
  const { server, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });
  mgr.saveQueue({ ...mgr.queue('main'), concurrent: 2 });
  const items = [1, 2, 3].map((i) => mgr.add({ url: `${base}/files/data.bin?n=${i}`, filename: `q${i}.bin`, start: 'later' }));
  let maxActive = 0;
  mgr.on('item', () => {
    maxActive = Math.max(maxActive, mgr.list().filter((x) => x.status === 'downloading' || x.status === 'connecting').length);
  });
  const done = new Promise((r) => mgr.once('queue-done', r));
  mgr.startQueue('main');
  await done;
  assert.ok(maxActive <= 2, `max active ${maxActive}`);
  for (const it of items) assert.strictEqual(mgr.get(it.id).r.status, 'completed');
});

test('speed limiter caps throughput', async (t) => {
  const { server, base } = await startServer();
  const { mgr } = newManager();
  t.after(async () => {
    await mgr.shutdown();
    server.close();
  });
  mgr.updateSettings({ speedLimiterOn: true, speedLimitKB: 2048 });
  const v = mgr.add({ url: `${base}/files/data.bin`, start: 'now' });
  await new Promise((r) => setTimeout(r, 2000));
  const got = mgr.get(v.id).r.downloaded;
  assert.ok(got < 2048 * 1024 * 3.2, `downloaded ${got} bytes in 2s with 2 MB/s cap`);
});

test('helpers', () => {
  assert.deepStrictEqual(expandBatch({ pattern: 'http://a/img*.jpg', from: 8, to: 10, width: 3 }), [
    'http://a/img008.jpg',
    'http://a/img009.jpg',
    'http://a/img010.jpg',
  ]);
  assert.deepStrictEqual(expandBatch({ pattern: 'http://a/*.txt', kind: 'letters', from: 'a', to: 'c' }).length, 3);
  assert.strictEqual(pickCategory(DEFAULT_CATEGORIES, 'x.MKV', 'http://h/x.MKV').id, 'video');
  assert.strictEqual(pickCategory(DEFAULT_CATEGORIES, 'x.unknown', 'http://h/').id, 'general');
  assert.strictEqual(filenameFromDisposition("attachment; filename*=UTF-8''na%C3%AFve.txt"), 'naïve.txt');
});
