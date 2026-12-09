'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Manager } = require('../src/core/manager');
const { probeMeta } = require('../src/core/http');
const { startCaptureServer, sanitizeSkipSite } = require('../src/main/capture-server');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-ux-'));

async function serve(t, handler) {
  const server = http.createServer(handler);
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('updating an expired URL clears cached finalUrl so resume fetches the fresh link', async (t) => {
  const payload = crypto.randomBytes(128 * 1024);
  let oldHits = 0;
  let freshHits = 0;
  const base = await serve(t, (req, res) => {
    if (req.url === '/old-final') {
      oldHits++;
      res.writeHead(403, 'Forbidden');
      return res.end();
    }
    if (req.url === '/fresh') {
      freshHits++;
      const m = /bytes=(\d+)-/.exec(req.headers.range || '');
      const start = m ? +m[1] : 0;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'Content-Length': payload.length - start,
      });
      return res.end(payload.subarray(start));
    }
    res.writeHead(404);
    res.end();
  });

  const dataDir = tmp();
  const dlDir = tmp();
  const m = new Manager({ dataDir, downloadDir: dlDir });
  t.after(() => clearTimeout(m._saveTimer));

  const v = m.add({ url: `${base}/expired`, dir: dlDir, filename: 'archive.bin' });
  const d = m.get(v.id);
  d.r.finalUrl = `${base}/old-final`;
  d.r.status = 'error';
  d.r.error = 'HTTP 403 Forbidden';

  m.setItem(v.id, { url: `${base}/fresh` });
  assert.equal(d.r.finalUrl, '', 'cached redirect URL cleared on URL change');
  assert.equal(d.r.error, null, 'stale error cleared on URL change');

  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(oldHits, 0, 'never requested the old expired finalUrl');
  assert.ok(freshHits >= 1, 'requested the refreshed URL');
  assert.deepEqual(fs.readFileSync(d.finalPath()), payload);
});

test('addItems adds heterogeneous items in a single added-many batch', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  let singleEvents = 0;
  let batchEvents = 0;
  m.on('added', () => singleEvents++);
  m.on('added-many', () => batchEvents++);

  const list = m.addItems([
    { url: 'https://a.example/one.zip', description: 'First', cookies: 'k=1', queueId: 'main', start: 'later' },
    { url: 'https://b.example/two.pdf', description: 'Second', cookies: 'k=2', queueId: 'main', start: 'later' },
    { url: 'not-a-valid-url' },
  ]);
  assert.equal(list.length, 2);
  assert.equal(singleEvents, 0);
  assert.equal(batchEvents, 1);
  assert.equal(m.get(list[0].id).r.cookies, 'k=1');
  assert.equal(m.get(list[1].id).r.description, 'Second');
});

test('reorderQueue adjusts queue order and startNext respects it', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));

  const a = m.add({ url: 'https://example.com/a.zip', queueId: 'main' });
  const b = m.add({ url: 'https://example.com/b.zip', queueId: 'main' });
  const c = m.add({ url: 'https://example.com/c.zip', queueId: 'main' });

  m.reorderQueue('main', c.id, 'top');
  assert.deepEqual(
    m._queueMembers('main').map((d) => d.id),
    [c.id, a.id, b.id]
  );

  m.reorderQueue('main', b.id, 'up');
  assert.deepEqual(
    m._queueMembers('main').map((d) => d.id),
    [c.id, b.id, a.id]
  );

  m.reorderQueue('main', c.id, 'down');
  assert.deepEqual(
    m._queueMembers('main').map((d) => d.id),
    [b.id, c.id, a.id]
  );
});

test('hashFile streams SHA-256 and MD5 checksums and diskSpace resolves missing subdirectories', async (t) => {
  const dlDir = tmp();
  const m = new Manager({ dataDir: tmp(), downloadDir: dlDir });
  t.after(() => clearTimeout(m._saveTimer));

  const v = m.add({ url: 'https://example.com/iso.bin', dir: dlDir, filename: 'iso.bin' });
  const d = m.get(v.id);
  const content = Buffer.from('rea-download-manager-checksum-test');
  fs.writeFileSync(d.finalPath(), content);
  d.r.status = 'completed';

  const sha = await m.hashFile(v.id, 'sha256');
  assert.equal(sha.algorithm, 'sha256');
  assert.equal(sha.hex, crypto.createHash('sha256').update(content).digest('hex'));

  const md5 = await m.hashFile(v.id, 'md5');
  assert.equal(md5.hex, crypto.createHash('md5').update(content).digest('hex'));

  await assert.rejects(() => m.hashFile(v.id, 'bogus'), /Unsupported hash/);

  const sp = await m.diskSpace(path.join(dlDir, 'does', 'not', 'exist'));
  assert.ok(sp && sp.free > 0, 'diskSpace walked up to existing parent directory');
});

test('probeMeta prefers HEAD with zero body bytes and falls back to GET on 405; Manager.probe includes duplicateItems', async (t) => {
  let headHits = 0;
  let getHits = 0;
  const base = await serve(t, (req, res) => {
    if (req.url === '/head-ok') {
      if (req.method === 'HEAD') {
        headHits++;
        res.writeHead(200, {
          'Content-Length': '12345',
          'Accept-Ranges': 'bytes',
          'Content-Disposition': 'attachment; filename="pkg.zip"',
          'Content-Type': 'application/zip',
        });
        return res.end();
      }
      getHits++;
      res.writeHead(200);
      return res.end('should not be fetched');
    }
    if (req.url === '/head-405') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        return res.end();
      }
      getHits++;
      res.writeHead(206, { 'Content-Range': 'bytes 0-99/100', 'Content-Length': '100' });
      return res.end(Buffer.alloc(100));
    }
    res.writeHead(404);
    res.end();
  });

  const p1 = await probeMeta(`${base}/head-ok`, { timeout: 5000 });
  assert.equal(headHits, 1);
  assert.equal(getHits, 0);
  assert.equal(p1.size, 12345);
  assert.equal(p1.resumable, true);
  assert.equal(p1.filename, 'pkg.zip');

  const p2 = await probeMeta(`${base}/head-405`, { timeout: 5000 });
  assert.equal(getHits, 1);
  assert.equal(p2.size, 100);
  assert.equal(p2.resumable, true);

  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const existing = m.add({ url: `${base}/head-ok`, filename: 'pkg.zip' });
  const probed = await m.probe(`${base}/head-ok`);
  assert.equal(probed.duplicates, 1);
  assert.equal(probed.duplicateItems.length, 1);
  assert.equal(probed.duplicateItems[0].id, existing.id);
});

test('capture server /skip-site accepts extension requests and validates hostnames', async (t) => {
  assert.deepEqual(sanitizeSkipSite({ host: 'Example.COM', skip: true }), { host: 'example.com', skip: true });
  assert.throws(() => sanitizeSkipSite({ host: 'bad host/path', skip: true }), /Valid host/);

  const calls = [];
  const server = startCaptureServer(
    0,
    {
      ping: () => ({ ok: true }),
      add: async () => ({ ok: true }),
      links: async () => ({ ok: true }),
      media: async () => ({ ok: true }),
      skipSite: async (payload) => {
        calls.push(payload);
        return { ok: true, captureSkipSites: payload.skip ? [payload.host] : [] };
      },
    },
    () => {}
  );
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;

  const okRes = await fetch(`http://127.0.0.1:${port}/skip-site`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'chrome-extension://abcdefghijklmnop' },
    body: JSON.stringify({ host: 'cdn.example.com', skip: true }),
  });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.deepEqual(body.captureSkipSites, ['cdn.example.com']);
  assert.equal(calls.length, 1);

  const denied = await fetch(`http://127.0.0.1:${port}/skip-site`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ host: 'cdn.example.com', skip: false }),
  });
  assert.equal(denied.status, 403);
});

test('batch remove emits a single removed-many event and completed snapshots are cached', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));

  const a = m.add({ url: 'https://example.com/1.zip' });
  const b = m.add({ url: 'https://example.com/2.zip' });
  const c = m.add({ url: 'https://example.com/3.zip' });
  m.get(a.id).r.status = 'completed';

  const snap1 = m._snapshotList();
  const snap2 = m._snapshotList();
  assert.strictEqual(snap1[0], snap2[0], 'completed snapshot object reused from cache');

  m.setItem(a.id, { description: 'updated' });
  const snap3 = m._snapshotList();
  assert.notStrictEqual(snap2[0], snap3[0], 'completed snapshot invalidated on edit');
  assert.equal(snap3[0].description, 'updated');

  let singleRemoved = 0;
  let batchRemoved = null;
  m.on('removed', () => singleRemoved++);
  m.on('removed-many', (ids) => (batchRemoved = ids));

  await m.remove([a.id, b.id, c.id]);
  assert.equal(singleRemoved, 0);
  assert.deepEqual(batchRemoved, [a.id, b.id, c.id]);
});

test('non-disk remove returns undo records and restoreRecords brings items back', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));

  const a = m.add({ url: 'https://example.com/done.zip', cookies: 'secret=1' });
  m.get(a.id).r.status = 'completed';
  const b = m.add({ url: 'https://example.com/pending.zip' });

  const undo = await m.remove([a.id, b.id], { deleteFiles: false });
  assert.equal(m.items.size, 0);
  assert.equal(undo.length, 2);
  assert.equal(undo[0].cookies, undefined, 'secrets stripped from undo snapshot');

  const restored = m.restoreRecords(undo);
  assert.equal(restored.length, 2);
  assert.equal(m.items.size, 2);
  assert.equal(m.get(a.id).r.status, 'completed');
  assert.equal(m.get(b.id).r.filename, 'pending.zip');
});

test('Manager persists preventSleep setting and testDns resolves localhost via system mode', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  assert.equal(m.settings.preventSleep, true);
  m.updateSettings({ preventSleep: false });
  assert.equal(m.settings.preventSleep, false);

  const res = await m.testDns({ mode: 'system' }, 'localhost');
  assert.equal(res.ok, true);
  assert.ok(res.addresses.length >= 1);
  await assert.rejects(() => m.testDns({ mode: 'custom', customUrl: 'http://insecure.example/dns' }), /https:\/\//);
});
