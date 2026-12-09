'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Download } = require('../src/core/download');
const { Manager } = require('../src/core/manager');
const { writeAtomic, readJsonSafe } = require('../src/core/safefile');
const { startCaptureServer, sanitizeAddItem, sanitizeLinks, hostAllowed } = require('../src/main/capture-server');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-safe-'));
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

// ---------- list and settings files ----------

test('a damaged list is set aside and the last backup is restored', () => {
  const dir = tmp();
  const file = path.join(dir, 'downloads.json');
  writeAtomic(file, '[{"id":"a"}]', { backup: true, backupEveryMs: 0 });
  writeAtomic(file, '[{"id":"b"}]', { backup: true, backupEveryMs: 0 }); // .bak now holds "a"
  fs.writeFileSync(file, '[{"id":"b"'); // torn write
  const r = readJsonSafe(file, Array.isArray);
  assert.equal(r.source, 'backup');
  assert.deepEqual(r.data, [{ id: 'a' }]);
  assert.ok(r.quarantined && fs.existsSync(r.quarantined), 'damaged copy is kept');
  assert.equal(fs.existsSync(file), false, 'the damaged file no longer sits where a save would replace it');
});

test('a damaged list with no backup is never overwritten by an empty one', (t) => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'downloads.json'), '{not json');
  const m = new Manager({ dataDir, downloadDir: tmp() });
  m.load();
  t.after(() => (clearInterval(m._timer), clearInterval(m._schedTimer), clearTimeout(m._saveTimer)));
  assert.equal(m.items.size, 0);
  assert.equal(m.recovered.length, 1);
  m.add({ url: 'https://example.com/new.zip' });
  m.flush();
  const kept = fs.readdirSync(dataDir).filter((n) => n.startsWith('downloads.json.corrupt-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(dataDir, kept[0]), 'utf8'), '{not json');
});

test('one unreadable record does not hide the rest of the list', (t) => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'downloads.json'), JSON.stringify([null, { id: 'ok', url: 'https://e.com/a.zip', filename: 'a.zip', dir: dataDir, segments: [] }]));
  const m = new Manager({ dataDir, downloadDir: tmp() });
  m.load();
  t.after(() => (clearInterval(m._timer), clearInterval(m._schedTimer), clearTimeout(m._saveTimer)));
  assert.deepEqual([...m.items.keys()], ['ok']);
  assert.equal(m.recovered[0].skippedRecords, 1);
});

test('only changed files are rewritten', (t) => {
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  m.add({ url: 'https://example.com/a.zip' });
  m.flush();
  fs.rmSync(path.join(dataDir, 'settings.json'));
  m.add({ url: 'https://example.com/b.zip' });
  m.flush();
  assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), false, 'settings were not touched');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8')).length, 2);
});

// ---------- saved logins ----------

test('with a vault, cookies and logins are saved encrypted and restored on load', (t) => {
  const dataDir = tmp();
  const vault = { encrypt: (s) => Buffer.from(s).reverse().toString('base64'), decrypt: (s) => Buffer.from(s, 'base64').reverse().toString() };
  const m = new Manager({ dataDir, downloadDir: tmp(), vault });
  t.after(() => clearTimeout(m._saveTimer));
  const v = m.add({ url: 'https://example.com/a.zip', cookies: 'session=secret', auth: { user: 'u', pass: 'hunter2' } });
  m.flush();
  const raw = fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8');
  assert.ok(!raw.includes('session=secret') && !raw.includes('hunter2'), 'no plain text on disk');

  const m2 = new Manager({ dataDir, downloadDir: tmp(), vault });
  m2.load();
  t.after(() => (clearInterval(m2._timer), clearInterval(m2._schedTimer), clearTimeout(m2._saveTimer)));
  assert.equal(m2.get(v.id).r.cookies, 'session=secret');
  assert.deepEqual(m2.get(v.id).r.auth, { user: 'u', pass: 'hunter2' });
});

test('a vault that cannot encrypt saves no login at all', (t) => {
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: tmp(), vault: { encrypt: () => null, decrypt: () => '' } });
  t.after(() => clearTimeout(m._saveTimer));
  m.add({ url: 'https://example.com/a.zip', cookies: 'session=secret' });
  m.flush();
  assert.ok(!fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8').includes('session=secret'));
});

// ---------- engine ----------

test('the saved list only claims bytes that a checkpoint has put on disk', async (t) => {
  let finish;
  const url = await serve(t, (_q, s) => {
    s.writeHead(206, { 'Content-Range': 'bytes 0-9/10', 'Content-Length': 10 });
    s.write('12345');
    finish = () => s.end('67890');
  });
  const d = new Download(record(url, tmp()), { timeout: 3000 });
  const run = d.start();
  while (!finish) await delay(10);
  await delay(100);
  assert.equal(d.r.segments[0].pos, 5);
  assert.equal(d.savedSegments()[0].pos, 0, 'not yet synced: not yet claimed');
  await d.checkpoint();
  assert.equal(d.savedSegments()[0].pos, 5);
  finish();
  await run;
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(d._durable, null);
});

test('a resume that finds a changed file stops instead of mixing versions', async (t) => {
  const seen = [];
  let hits = 0;
  const url = await serve(t, (q, s) => {
    hits++;
    seen.push(q.headers['if-range']);
    if (hits === 1) {
      s.writeHead(206, { 'Content-Range': 'bytes 0-2999/3000', 'Content-Length': 3000, ETag: '"v1"' });
      s.write(Buffer.alloc(500, 1), () => s.destroy());
    } else {
      s.writeHead(200, { 'Content-Length': 3000, ETag: '"v2"' }); // If-Range failed: whole new file
      s.end(Buffer.alloc(3000, 2));
    }
  });
  const d = new Download(record(url, tmp()), { timeout: 3000, maxRetries: 5 });
  await d.start();
  assert.equal(d.r.status, 'error');
  assert.match(d.r.error, /changed on the server/);
  assert.equal(hits, 2, 'no retry loop for a changed file');
  assert.equal(seen[1], '"v1"');
});

test('bytes from the wrong range are never written', async (t) => {
  let hits = 0;
  const url = await serve(t, (q, s) => {
    hits++;
    if (hits === 1) {
      s.writeHead(206, { 'Content-Range': 'bytes 0-2999/3000', 'Content-Length': 3000 });
      s.write(Buffer.alloc(500, 1));
      setTimeout(() => s.destroy(), 100); // let the 500 bytes arrive first
    } else {
      // Ignores the requested start and sends from byte 0 again.
      s.writeHead(206, { 'Content-Range': 'bytes 0-2999/3000', 'Content-Length': 3000 });
      s.end(Buffer.alloc(3000, 9));
    }
  });
  const dir = tmp();
  const d = new Download(record(url, dir), { timeout: 3000, maxRetries: 1 });
  await d.start();
  assert.equal(d.r.status, 'error');
  assert.match(d.r.error, /wrong byte range/);
  const part = fs.readFileSync(path.join(dir, 'file.bin.rdmpart'));
  assert.ok(!part.includes(9), 'nothing from the bad answer reached the file');
});

test('a download that cannot fit on the disk fails before using any bandwidth', async (t) => {
  const real = fsp.statfs;
  fsp.statfs = async () => ({ bavail: 1, bsize: 1024 });
  t.after(() => (fsp.statfs = real));
  let hits = 0;
  const url = await serve(t, (_q, s) => {
    hits++;
    s.writeHead(206, { 'Content-Range': 'bytes 0-99/100', 'Content-Length': 100 });
    s.end(Buffer.alloc(100));
  });
  const d = new Download(record(url, tmp()), { timeout: 3000 });
  await d.start();
  assert.equal(d.r.status, 'error');
  assert.match(d.r.error, /Not enough disk space/);
  assert.equal(hits, 1, 'only the probe');
});

test('the final name is never taken from a file that appears at the last moment', async (t) => {
  const dir = tmp();
  const url = await serve(t, (_q, s) => {
    s.writeHead(206, { 'Content-Range': 'bytes 0-3/4', 'Content-Length': 4 });
    s.end('data');
  });
  const d = new Download(record(url, dir), { timeout: 3000 });
  // Another program creates the name between the free-name check and the move.
  const real = fsp.link;
  fsp.link = async (...a) => {
    fs.writeFileSync(path.join(dir, 'file.bin'), 'theirs');
    fsp.link = real;
    return real(...a);
  };
  t.after(() => (fsp.link = real));
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(fs.readFileSync(path.join(dir, 'file.bin'), 'utf8'), 'theirs');
  assert.equal(fs.readFileSync(path.join(dir, 'file (1).bin'), 'utf8'), 'data');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['file (1).bin', 'file.bin']);
});

// ---------- capture server ----------

test('a browser hand-off cannot choose the folder, queue or login', () => {
  const item = sanitizeAddItem({ url: 'https://x/y.zip', dir: 'C:/Windows/System32', queueId: 'q', auth: { user: 'a' }, referer: 'https://x/', size: 12.7, cookies: 'a=b', extra: 1 });
  assert.deepEqual(item, { url: 'https://x/y.zip', referer: 'https://x/', cookies: 'a=b', size: 12 });
  assert.throws(() => sanitizeAddItem({ dir: 'x' }), /url required/);
  assert.throws(() => sanitizeAddItem([]), /JSON object/);
  const links = sanitizeLinks({ links: [{ url: 'https://a/b', text: 't', x: 1 }, { nope: 1 }], cookieMap: { 'a.com': 'k=v', __proto__: 'x', 'b.com': 5 }, referer: 'r' });
  assert.deepEqual(links.links, [{ url: 'https://a/b', text: 't' }]);
  assert.deepEqual(Object.keys(links.cookieMap), ['a.com']);
});

test('the capture server answers only to its own loopback host name', async (t) => {
  const server = startCaptureServer(0, { ping: () => ({ app: 'rea-dm' }), add: async () => ({}), links: async () => ({}) }, (e) => assert.fail(e));
  await new Promise((r) => server.once('listening', r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const port = server.address().port;
  const get = (host) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/ping', headers: { Host: host } }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject);
    });
  assert.equal(await get(`127.0.0.1:${port}`), 200);
  assert.equal(await get(`localhost:${port}`), 200);
  assert.equal(await get(`rebind.evil.example:${port}`), 403);
  assert.equal(hostAllowed(undefined, port), false);
});
