'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Download, MIN_SPLIT } = require('../src/core/download');
const { Manager } = require('../src/core/manager');
const { Limiter } = require('../src/core/limiter');
const { DohResolver } = require('../src/core/dns');
const { parseExpectedChecksum } = require('../src/shared/bridge-contract');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-p1-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function serve(t, handler) {
  const server = http.createServer(handler);
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, url: `http://127.0.0.1:${server.address().port}/file.bin` };
}

test('bounded segments reuse warm HTTP/1.1 keep-alive sockets', async (t) => {
  const size = 4 * MIN_SPLIT; // 8 MB -> 4 bounded ranges with connections=2 forces sequential reuse
  const data = crypto.randomBytes(size);
  const sockets = new Set();
  let requests = 0;
  const { server, url } = await serve(t, (req, res) => {
    requests++;
    sockets.add(req.socket);
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(size - 1, +m[2]) : size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
      Connection: 'keep-alive',
    });
    res.end(data.subarray(start, end + 1));
  });
  server.keepAliveTimeout = 10000;

  const dir = tmp();
  const d = new Download(
    {
      id: 'ka',
      url,
      finalUrl: url,
      filename: 'ka.bin',
      filenameLocked: true,
      dir,
      connections: 2,
      segments: [],
      status: 'paused',
      prefetchedProbe: { finalUrl: url, size, resumable: true, etag: '"ka"', filename: 'ka.bin', at: Date.now() },
    },
    { timeout: 10000 }
  );
  // Pre-split into 4 ranges on 2 connections so each worker runs 2 bounded requests sequentially.
  d.r.size = size;
  d.r.resumable = true;
  const chunk = size / 4;
  d.r.segments = [0, 1, 2, 3].map((i) => ({ start: i * chunk, end: (i + 1) * chunk - 1, pos: i * chunk }));
  fs.writeFileSync(path.join(dir, 'ka.bin.rdmpart'), Buffer.alloc(0));
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'ka.bin'))), sha(data));
  assert.ok(requests >= 4, `expected >= 4 requests, got ${requests}`);
  assert.ok(sockets.size < requests, `expected keep-alive socket reuse (${sockets.size} sockets for ${requests} requests)`);
});

test('segment 0 reused from probe is aborted by stall watchdog and recovers', async (t) => {
  const data = crypto.randomBytes(64 * 1024);
  let hits = 0;
  const { url } = await serve(t, (req, res) => {
    hits++;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(data.length - 1, +m[2]) : data.length - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': end - start + 1,
    });
    if (hits === 1) {
      // Send initial bytes then hang forever on the probe response (segment 0).
      res.write(data.subarray(0, 8192));
      return;
    }
    res.end(data.subarray(start, end + 1));
  });

  const dir = tmp();
  const d = new Download(
    { id: 's0', url, filename: 's0.bin', filenameLocked: true, dir, connections: 1, segments: [], status: 'paused' },
    { timeout: 15000, stallTimeoutMs: 180, maxRetries: 3 }
  );
  const ticker = setInterval(() => d.sampleSpeed(), 40);
  t.after(() => clearInterval(ticker));
  const t0 = Date.now();
  await d.start();
  const elapsed = Date.now() - t0;
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 's0.bin'))), sha(data));
  assert.ok(hits >= 2, 'stalled probe socket was aborted and retried');
  assert.ok(elapsed < 4000, `recovered quickly (${elapsed}ms) instead of waiting for 15s socket timeout`);
});

test('prefetched probe skips duplicate serial probe RTT and launches bounded workers at t=0', async (t) => {
  const size = 4 * MIN_SPLIT;
  const data = crypto.randomBytes(size);
  const ranges = [];
  const { url } = await serve(t, (req, res) => {
    ranges.push(req.headers.range || '');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(size - 1, +m[2]) : size - 1;
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    res.end(data.subarray(start, end + 1));
  });

  const dir = tmp();
  const d = new Download(
    {
      id: 'pf',
      url,
      filename: 'pf.bin',
      filenameLocked: true,
      dir,
      connections: 4,
      segments: [],
      status: 'paused',
      prefetchedProbe: { finalUrl: url, size, resumable: true, etag: '"pf"', filename: 'pf.bin', at: Date.now() },
    },
    { timeout: 10000 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'pf.bin'))), sha(data));
  assert.ok(
    ranges.every((r) => /^bytes=\d+-\d+$/.test(r)),
    `expected zero open-ended probe bytes=0- requests, got: ${ranges.join(', ')}`
  );
});

test('non-resumable download negotiates gzip compression and decompresses cleanly', async (t) => {
  const raw = Buffer.from('Rea Download Manager compression test payload!\n'.repeat(2000));
  const gz = zlib.gzipSync(raw);
  let sawGzip = false;
  let hits = 0;
  const { url } = await serve(t, (req, res) => {
    hits++;
    if (hits === 1) {
      // Probe returns 200 without Range support then closes mid-stream so worker retries with allowCompression.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(raw.subarray(0, 100), () => res.destroy());
      return;
    }
    sawGzip = /gzip/i.test(req.headers['accept-encoding'] || '');
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
    res.end(gz);
  });

  const dir = tmp();
  const d = new Download(
    { id: 'gz', url, filename: 'text.txt', filenameLocked: true, dir, connections: 4, segments: [], status: 'paused' },
    { timeout: 5000, maxRetries: 3 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sawGzip, true, 'non-resumable retry negotiated gzip');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'text.txt')), raw);
});

test('Limiter tolerates backward clock jumps and serves multiple owners round-robin', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const settle = () => new Promise((r) => setImmediate(r));
  const lim = new Limiter(1000);
  await lim.take(1000); // drain initial bucket

  // Simulate backward NTP jump: tokens must never go negative beyond debt and must recover cleanly.
  lim.last = 20000;
  lim.refill();
  assert.equal(lim.last, 10000);
  assert.ok(lim.tokens >= 0);

  const order = [];
  const p = [
    lim.take(100, null, 'A').then(() => order.push('A1')),
    lim.take(100, null, 'A').then(() => order.push('A2')),
    lim.take(100, null, 'A').then(() => order.push('A3')),
    lim.take(100, null, 'B').then(() => order.push('B1')),
  ];
  for (let i = 0; i < 450; i += 10) {
    t.mock.timers.tick(10);
    await settle();
  }
  await Promise.all(p);
  assert.deepEqual(order, ['A1', 'B1', 'A2', 'A3'], 'owner B is not starved behind owner A queue');
});

test('DohResolver interleaves A/AAAA records and deprioritizes failed address families', async () => {
  const resolver = new DohResolver({ mode: 'cloudflare' });
  resolver._putCache('https://1.1.1.1/dns-query|dual.example|1', 0, [
    { address: '198.51.100.1', family: 4, ttl: 120 },
    { address: '198.51.100.2', family: 4, ttl: 120 },
  ]);
  resolver._putCache('https://1.1.1.1/dns-query|dual.example|28', 0, [
    { address: '2001:db8::1', family: 6, ttl: 120 },
    { address: '2001:db8::2', family: 6, ttl: 120 },
  ]);

  const interleaved = await resolver.resolve('dual.example', 0);
  assert.deepEqual(
    interleaved.map((r) => r.family),
    [4, 6, 4, 6]
  );

  resolver.reportFamilyFailure(6);
  const deprioritized = await resolver.resolve('dual.example', 0);
  assert.deepEqual(
    deprioritized.map((r) => r.family),
    [4, 4, 6, 6]
  );
});

test('Manager caches vault encryption, skips downloads.json on bounds/settings save, overlays active.json, and hashes SHA-512 in worker', async (t) => {
  const dataDir = tmp();
  const dlDir = tmp();
  let encryptCalls = 0;
  const vault = {
    encrypt: (s) => {
      encryptCalls++;
      return Buffer.from(s).toString('base64');
    },
    decrypt: (s) => Buffer.from(s, 'base64').toString('utf8'),
  };
  const m = new Manager({ dataDir, downloadDir: dlDir, vault });
  t.after(() => clearTimeout(m._saveTimer));

  const v = m.add({ url: 'https://example.com/pkg.bin', cookies: 'sid=1', filename: 'pkg.bin', dir: dlDir });
  m.flush();
  assert.equal(encryptCalls, 1);

  // Re-serializing with unchanged secrets must reuse the cached sealed ciphertext.
  m._serializeList();
  assert.equal(encryptCalls, 1, 'sealed secret cache prevented redundant OS vault encrypt');

  // updateWindowBounds must only dirty settings.json, never downloads.json.
  fs.rmSync(path.join(dataDir, 'downloads.json'));
  m.updateWindowBounds({ x: 10, y: 20, width: 1000, height: 700 });
  m.flush();
  assert.equal(fs.existsSync(path.join(dataDir, 'downloads.json')), false, 'bounds save did not rewrite downloads.json');
  assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);

  // active.json checkpoint overlay on reload.
  m._dirty.list = true;
  m.flush();
  fs.writeFileSync(
    path.join(dataDir, 'active.json'),
    JSON.stringify({ [v.id]: { downloaded: 4096, segments: [{ start: 0, end: 8191, pos: 4096 }] } })
  );
  const m2 = new Manager({ dataDir, downloadDir: dlDir, vault });
  m2.load();
  t.after(() => (clearInterval(m2._timer), clearInterval(m2._schedTimer), clearTimeout(m2._saveTimer)));
  assert.equal(m2.get(v.id).r.downloaded, 4096, 'active.json checkpoint merged on load');

  // Worker-thread SHA-512 hash + parseExpectedChecksum SHA-512 support.
  const payload = Buffer.from('hello worker sha512');
  fs.writeFileSync(path.join(dlDir, 'pkg.bin'), payload);
  const expected512 = crypto.createHash('sha512').update(payload).digest('hex');
  assert.deepEqual(parseExpectedChecksum(`sha512:${expected512}`), { algorithm: 'sha512', expected: expected512 });
  const got = await m2.hashFile(v.id, 'sha512');
  assert.deepEqual(got, { algorithm: 'sha512', hex: expected512 });
});
