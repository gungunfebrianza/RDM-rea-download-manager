'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { expandPathTemplate, categoryDir, wildcardMatch } = require('../src/core/rules');
const { DohResolver, QTYPE_A, QTYPE_AAAA, encodeDnsQuery, destroyDohAgents } = require('../src/core/dns');
const { parseServerDigest, configureHttp, getHttpConfig } = require('../src/core/http');
const { Download, MIN_SPLIT } = require('../src/core/download');
const { MediaJob, looksLikePlaylist, playlistEntries, defaultPlaylistOptions } = require('../src/core/media');
const { Manager, normalizeExpectedHash, isSafeArchiveEntry } = require('../src/core/manager');
const { createCaptureHandlers } = require('../src/main/capture-handlers');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-smart-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function buildDnsReply(queryBuf, answers = [], rcode = 0) {
  let off = 12;
  while (off < queryBuf.length && queryBuf[off] !== 0) off += 1 + queryBuf[off];
  off += 1 + 4;
  const question = queryBuf.subarray(12, off);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(queryBuf.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | (rcode & 0x0f), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(answers.length, 6);
  const parts = [header, question];
  for (const a of answers) {
    const rdata = Buffer.from(a.ip.split('.').map(Number));
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(a.type, 0);
    meta.writeUInt16BE(1, 2);
    meta.writeUInt32BE(a.ttl ?? 60, 4);
    meta.writeUInt16BE(rdata.length, 8);
    parts.push(Buffer.from([0xc0, 0x0c]), meta, rdata);
  }
  return Buffer.concat(parts);
}

test('expandPathTemplate expands tokens safely and prevents traversal', () => {
  const now = new Date('2026-05-09T12:00:00Z');
  const out = expandPathTemplate('{site}/{date}/{ext}/{category}', {
    url: 'https://releases.example.com/files/app.zip',
    filename: 'app.zip',
    category: 'Compressed',
    now,
  });
  assert.equal(out, 'releases.example.com/2026-05-09/zip/Compressed');

  const evil = expandPathTemplate('{site}/{category}', {
    site: '../../Windows/System32',
    category: '..\\evil',
    now,
  });
  assert.ok(!evil.includes('..'), `expected no traversal in ${evil}`);

  const base = path.join(os.tmpdir(), 'dlbase');
  const dir = categoryDir({ name: 'Compressed', dir: '{site}/{ext}' }, base, {
    url: 'https://github.com/a/b.tar.gz',
    filename: 'b.tar.gz',
  });
  assert.equal(dir, path.join(base, 'github.com', 'gz'));
  assert.equal(wildcardMatch('*.github.com', 'api.github.com'), true);
  assert.equal(wildcardMatch('*.github.com', 'api.github.com'), true); // cache hit
});

test('DoH Happy Eyeballs returns IPv4 fast without blocking on a slow AAAA query', async (t) => {
  const timers = [];
  const dohServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let off = 12;
      while (off < body.length && body[off] !== 0) off += 1 + body[off];
      const qtype = body.readUInt16BE(off + 1);
      if (qtype === QTYPE_A) {
        const reply = buildDnsReply(body, [{ type: QTYPE_A, ip: '198.51.100.7', ttl: 60 }]);
        res.writeHead(200, { 'Content-Type': 'application/dns-message', 'Content-Length': reply.length });
        res.end(reply);
      } else {
        // Simulate a slow AAAA query (600 ms).
        const tm = setTimeout(() => {
          const reply = buildDnsReply(body, []);
          res.writeHead(200, { 'Content-Type': 'application/dns-message', 'Content-Length': reply.length });
          res.end(reply);
        }, 600);
        tm.unref?.();
        timers.push(tm);
      }
    });
  });
  await listen(dohServer);
  t.after(() => {
    timers.forEach((tm) => clearTimeout(tm));
    destroyDohAgents();
    dohServer.closeAllConnections();
    dohServer.close();
  });

  const resolver = new DohResolver({
    mode: 'custom',
    customUrl: `http://127.0.0.1:${dohServer.address().port}/dns-query`,
    allowHttp: true,
    graceMs: 30,
  });
  const t0 = Date.now();
  const records = await resolver.resolve('fastv4.example.test', 0);
  const elapsed = Date.now() - t0;
  assert.equal(records[0].address, '198.51.100.7');
  assert.ok(elapsed < 400, `expected Happy Eyeballs fast return (<400ms), took ${elapsed}ms`);
});

test('parseServerDigest parses Repr-Digest, Digest, and Content-MD5 headers', () => {
  const payload = Buffer.from('rea-digest-check');
  const sha256B64 = crypto.createHash('sha256').update(payload).digest('base64');
  const sha256Hex = crypto.createHash('sha256').update(payload).digest('hex');
  const md5B64 = crypto.createHash('md5').update(payload).digest('base64');
  const md5Hex = crypto.createHash('md5').update(payload).digest('hex');

  assert.deepEqual(parseServerDigest({ 'repr-digest': `sha-256=:${sha256B64}:` }), { algorithm: 'sha256', hex: sha256Hex });
  assert.deepEqual(parseServerDigest({ digest: `sha-256=${sha256B64}` }), { algorithm: 'sha256', hex: sha256Hex });
  assert.deepEqual(parseServerDigest({ 'content-md5': md5B64 }), { algorithm: 'md5', hex: md5Hex });
  assert.equal(parseServerDigest({ 'content-md5': 'invalid' }), null);

  const prev = getHttpConfig();
  configureHttp({ http2: false });
  assert.equal(getHttpConfig().http2, false);
  configureHttp({ http2: prev.http2 });
});

test('Download reuses finalUrl, detects stalls quickly, and verifies server digest automatically', async (t) => {
  const data = crypto.randomBytes(256 * 1024);
  const sha256B64 = crypto.createHash('sha256').update(data).digest('base64');
  const sha256Hex = crypto.createHash('sha256').update(data).digest('hex');
  let redirectHits = 0;
  let finalHits = 0;

  const base = await serve(t, (req, res) => {
    if (req.url === '/redir') {
      redirectHits++;
      res.writeHead(302, { Location: '/real.bin' });
      return res.end();
    }
    if (req.url === '/real.bin') {
      finalHits++;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const start = m ? +m[1] : 0;
      const end = m && m[2] !== '' ? Math.min(data.length - 1, +m[2]) : data.length - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': end - start + 1,
        'Repr-Digest': `sha-256=:${sha256B64}:`,
      });
      return res.end(data.subarray(start, end + 1));
    }
    res.writeHead(404);
    res.end();
  });

  const dlDir = tmp();
  const m = new Manager({ dataDir: tmp(), downloadDir: dlDir });
  t.after(() => clearTimeout(m._saveTimer));

  const checked = new Promise((resolve) => m.once('checksum', resolve));
  const v = m.add({ url: `${base}/redir`, finalUrl: `${base}/real.bin`, dir: dlDir, filename: 'real.bin' });
  const d = m.get(v.id);
  await d.start();
  const verified = await checked;

  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(redirectHits, 0, 'skipped redirect hop by reusing finalUrl');
  assert.ok(finalHits >= 1);
  assert.equal(verified.checksum?.status, 'ok');
  assert.equal(verified.checksum?.algorithm, 'sha256');
  assert.equal(verified.checksum?.actual, sha256Hex);
  assert.equal(verified.checksum?.source, 'server');
});

test('Download stall watchdog aborts a silent worker and recovers before full socket timeout', async (t) => {
  const data = crypto.randomBytes(4 * 1024 * 1024);
  let rangeAttempt = 0;
  const openRes = [];
  const base = await serve(t, (req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(data.length - 1, +m[2]) : data.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': end - start + 1,
    });
    if (start > 0 && ++rangeAttempt === 1) {
      // Stall first secondary range silently; stall watchdog should abort and retry it.
      openRes.push(res);
      return;
    }
    res.end(data.subarray(start, end + 1));
  });
  t.after(() => openRes.forEach((r) => r.destroy()));

  const dir = tmp();
  const d = new Download(
    { id: 'stall', url: `${base}/big.bin`, filename: 'big.bin', filenameLocked: true, dir, connections: 2, segments: [], status: 'paused' },
    { timeout: 15000, stallTimeoutMs: 120, maxRetries: 4 }
  );
  const ticker = setInterval(() => d.sampleSpeed(), 50);
  t.after(() => clearInterval(ticker));
  const t0 = Date.now();
  await d.start();
  clearInterval(ticker);

  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'big.bin'))), sha(data));
  assert.ok(Date.now() - t0 < 5000, 'recovered via stall watchdog well before 15s timeout');
});

test('Manager smart features: mirror dupes, scheduled/temp throttle, reconnect retry, completed move, numeric reorder, host concurrency, and fast /downloads', async (t) => {
  const dlDir = tmp();
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: dlDir });
  t.after(async () => {
    clearTimeout(m._saveTimer);
    if (m._tempThrottle?.timer) clearTimeout(m._tempThrottle.timer);
  });

  // 1. Mirror duplicate detection by ETag + size and filename + size
  const a = m.add({ url: 'https://mirror1.example/pkg-1.0.zip', dir: dlDir, filename: 'pkg-1.0.zip', size: 9999 });
  m.get(a.id).r.etag = '"abc123"';
  m.get(a.id).r.status = 'completed';
  fs.writeFileSync(path.join(dlDir, 'pkg-1.0.zip'), 'hello-world');

  const etagMatches = m.findSameFile('https://mirror2.example/other.zip', 9999, { etag: '"abc123"' });
  assert.equal(etagMatches.length, 1);
  assert.equal(etagMatches[0].id, a.id);

  const nameMatches = m.findSameFile('https://mirror3.example/dl?id=7', 9999, { filename: 'pkg-1.0.zip' });
  assert.equal(nameMatches.length, 1);
  assert.equal(nameMatches[0].id, a.id);

  // 2. Safe rename & move of a completed file on disk
  const subDir = path.join(dlDir, 'moved');
  const moved = await m.moveItemFile(a.id, { filename: 'pkg-renamed.zip', dir: subDir });
  assert.equal(moved.filename, 'pkg-renamed.zip');
  assert.equal(moved.dir, subDir);
  assert.equal(fs.readFileSync(path.join(subDir, 'pkg-renamed.zip'), 'utf8'), 'hello-world');
  assert.equal(fs.existsSync(path.join(dlDir, 'pkg-1.0.zip')), false);

  // 3. Incremental _jsonCache serialization produces valid JSON and invalidates on edit
  const json1 = m._serializeList();
  assert.ok(m._jsonCache.has(a.id));
  m.setItem(a.id, { description: 'cached check' });
  assert.equal(m._jsonCache.has(a.id), false);
  const parsed = JSON.parse(m._serializeList());
  assert.equal(parsed.find((x) => x.id === a.id).description, 'cached check');
  assert.equal(JSON.parse(json1).length, 1);

  // 4. Temporary Gentle Mode throttle & scheduled speed limit
  const th = m.setTemporaryThrottle(512, 30);
  assert.equal(th.effectiveLimitKB, 512);
  assert.equal(m.globalLimiter.rate, 512 * 1024);
  m.setTemporaryThrottle(0, 0);
  assert.equal(m.globalLimiter.rate, 0);

  m.updateSettings({
    speedSchedule: { enabled: true, start: '22:00', stop: '06:00', limitKB: 1024, days: [0, 1, 2, 3, 4, 5, 6] },
  });
  assert.equal(m._isSpeedScheduleActive(new Date('2026-05-09T23:30:00')), true);
  assert.equal(m._isSpeedScheduleActive(new Date('2026-05-09T03:15:00')), true);
  assert.equal(m._isSpeedScheduleActive(new Date('2026-05-09T12:00:00')), false);

  // 5. Numeric reorderQueue for drag-and-drop
  const q1 = m.add({ url: 'https://host.example/1.bin', queueId: 'main' });
  const q2 = m.add({ url: 'https://host.example/2.bin', queueId: 'main' });
  const q3 = m.add({ url: 'https://host.example/3.bin', queueId: 'main' });
  m.reorderQueue('main', q3.id, 1);
  assert.deepEqual(
    m._queueMembers('main').map((d) => d.id),
    [q1.id, q3.id, q2.id]
  );

  // 6. Auto-resume transient network failures only (not 404s)
  const netFail = m.get(q1.id);
  netFail.r.status = 'error';
  netFail.r.error = 'getaddrinfo ENOTFOUND host.example';
  let startedNet = 0;
  netFail.start = () => startedNet++;

  const http404 = m.get(q2.id);
  http404.r.status = 'error';
  http404.r.error = 'HTTP 404 Not Found';
  let started404 = 0;
  http404.start = () => started404++;

  const retried = m.retryTransientFailed();
  assert.deepEqual(retried, [q1.id]);
  assert.equal(startedNet, 1);
  assert.equal(started404, 0);

  // 7. Capture handler /downloads avoids calling manager.list()
  let listCalls = 0;
  const origList = m.list.bind(m);
  m.list = () => {
    listCalls++;
    return origList();
  };
  const handlers = createCaptureHandlers({
    manager: m,
    ui: { version: '0.4.0', showWindow() {}, emit() {}, openFile() {}, showInFolder() {} },
  });
  const dlResp = await handlers.downloads({});
  assert.equal(listCalls, 0, '/downloads must not rebuild the full list');
  assert.ok(dlResp.items.length >= 1);

  // 8. Archive zip-slip protection & expected hash normalization
  assert.equal(isSafeArchiveEntry('folder/file.txt'), true);
  assert.equal(isSafeArchiveEntry('../escape.txt'), false);
  assert.equal(isSafeArchiveEntry('/etc/passwd'), false);
  assert.equal(isSafeArchiveEntry('C:\\Windows\\system.ini'), false);
  assert.deepEqual(normalizeExpectedHash('a'.repeat(64)), { algorithm: 'sha256', hex: 'a'.repeat(64) });
  assert.deepEqual(normalizeExpectedHash('b'.repeat(32)), { algorithm: 'md5', hex: 'b'.repeat(32) });
  assert.equal(normalizeExpectedHash('not-a-hash'), null);
});

test('Media helpers detect playlists, extract entries, and allow higher -N concurrency', () => {
  assert.equal(looksLikePlaylist('https://www.youtube.com/playlist?list=PL123'), true);
  assert.equal(looksLikePlaylist('https://www.youtube.com/watch?v=abc&list=PL123'), false);
  const entries = playlistEntries(
    { extractor_key: 'YoutubeTab', entries: [{ id: 'vid1', title: 'First', duration: 120 }, { url: 'https://vimeo.com/99', title: 'Second' }] },
    'https://www.youtube.com/playlist?list=PL123'
  );
  assert.equal(entries.length, 2);
  assert.equal(entries[0].url, 'https://www.youtube.com/watch?v=vid1');
  assert.equal(entries[1].url, 'https://vimeo.com/99');
  assert.ok(defaultPlaylistOptions(true).some((o) => o.audio));

  const job = new MediaJob(
    { id: 'm1', url: 'https://example.com/v', dir: os.tmpdir(), format: 'b', connections: 12 },
    { tools: { ffmpeg: () => null } }
  );
  const a = job.args(null);
  assert.equal(a[a.indexOf('-N') + 1], '12');
  assert.equal(a[a.indexOf('--http-chunk-size') + 1], '10M');
});

test('Session and lifetime download stats track bytes, speeds, categories, persistence, and reset', async (t) => {
  const payload = crypto.randomBytes(128 * 1024);
  const base = await serve(t, (req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(payload.length - 1, +m[2]) : payload.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': end - start + 1,
    });
    res.end(payload.subarray(start, end + 1));
  });

  const dataDir = tmp();
  const dlDir = tmp();
  const m = new Manager({ dataDir, downloadDir: dlDir });
  m.load();
  t.after(async () => await m.shutdown());

  const v = m.add({ url: `${base}/pack.zip`, dir: dlDir, filename: 'pack.zip', category: 'compressed' });
  const d = m.get(v.id);
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  m._recordStatsSpeed(4 * 1024 * 1024);
  m._recordStatsSpeed(8 * 1024 * 1024);
  m.flush(true);

  const st1 = m.getStats();
  assert.equal(st1.session.bytes, payload.length);
  assert.equal(st1.session.completed, 1);
  assert.equal(st1.session.peakSpeed, 8 * 1024 * 1024);
  assert.equal(st1.session.avgSpeed, 6 * 1024 * 1024);
  assert.equal(st1.today.bytes, payload.length);
  assert.equal(st1.today.completed, 1);
  assert.equal(st1.lifetime.bytes, payload.length);
  assert.equal(st1.lifetime.completed, 1);
  assert.equal(st1.dailyHistory.length, 7);
  assert.equal(st1.byCategory[0].id, 'compressed');
  assert.equal(st1.byCategory[0].bytes, payload.length);

  // Reload into a fresh Manager instance: session resets, lifetime & today persist.
  const m2 = new Manager({ dataDir, downloadDir: dlDir });
  m2.load();
  t.after(async () => await m2.shutdown());
  const st2 = m2.getStats();
  assert.equal(st2.session.bytes, 0);
  assert.equal(st2.session.completed, 0);
  assert.equal(st2.lifetime.bytes, payload.length);
  assert.equal(st2.lifetime.completed, 1);
  assert.equal(st2.today.bytes, payload.length);

  const cleared = m2.resetStats();
  assert.equal(cleared.lifetime.bytes, 0);
  assert.equal(cleared.lifetime.completed, 0);
  assert.equal(cleared.byCategory.length, 0);
});
