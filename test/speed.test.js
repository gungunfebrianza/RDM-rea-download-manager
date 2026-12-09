'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Download, MIN_SPLIT } = require('../src/core/download');
const { Limiter } = require('../src/core/limiter');
const { DohResolver } = require('../src/core/dns');

// Limiter timers are unref'd so they never keep the app alive on their own. Hold
// the event loop open while this file runs, or Node 22 exits mid-wait and the
// pending tests are cancelled.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-spd-'));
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

test('sends bounded Range headers and evenly pre-splits non-power-of-2 connections', async (t) => {
  const size = 6 * MIN_SPLIT; // 12 MB -> 6 equal 2 MB segments
  const data = crypto.randomBytes(size);
  const ranges = [];
  const url = await serve(t, (req, res) => {
    const hdr = req.headers.range || '';
    ranges.push(hdr);
    const m = /bytes=(\d+)-(\d*)/.exec(hdr);
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(size - 1, +m[2]) : size - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
    });
    res.end(data.subarray(start, end + 1));
  });

  const dir = tmp();
  const d = new Download(
    { id: 'even', url, filename: 'even.bin', filenameLocked: true, dir, connections: 6, segments: [], status: 'paused' },
    { timeout: 10000 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'even.bin'))), sha(data));

  // Initial probe is bytes=0-, all 5 secondary workers must issue bounded ranges (bytes=start-end).
  const secondary = ranges.slice(1);
  assert.ok(secondary.length >= 5, `expected >= 5 secondary range requests, got ${secondary.length}`);
  assert.ok(
    secondary.every((r) => /^bytes=\d+-\d+$/.test(r)),
    `expected bounded Range headers, got: ${secondary.join(', ')}`
  );
});

test('HTTP 429 halves active connection cap and respects Retry-After', async (t) => {
  const data = crypto.randomBytes(512 * 1024);
  let rateLimited = false;
  const url = await serve(t, (req, res) => {
    const hdr = req.headers.range || '';
    const m = /bytes=(\d+)-(\d*)/.exec(hdr);
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(data.length - 1, +m[2]) : data.length - 1;
    // Probe succeeds; first resumed range triggers 429 with short Retry-After.
    if (start > 0 && !rateLimited) {
      rateLimited = true;
      res.writeHead(429, { 'Retry-After': '0' });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${data.length}`,
      'Content-Length': end - start + 1,
    });
    res.end(data.subarray(start, end + 1));
  });

  const dir = tmp();
  const part = path.join(dir, 'rl.bin.rdmpart');
  fs.writeFileSync(part, data.subarray(0, 128 * 1024));
  const d = new Download(
    {
      id: 'rl',
      url,
      finalUrl: url,
      filename: 'rl.bin',
      filenameLocked: true,
      dir,
      size: data.length,
      resumable: true,
      connections: 8,
      downloaded: 128 * 1024,
      segments: [{ start: 0, end: data.length - 1, pos: 128 * 1024 }],
      status: 'paused',
    },
    { timeout: 5000, maxRetries: 3 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(d._connCap, 4, 'connection cap halved from 8 to 4 after 429');
  assert.equal(sha(fs.readFileSync(path.join(dir, 'rl.bin'))), sha(data));
});

test('DohResolver round-robins across multiple CDN edge IPs', async () => {
  const resolver = new DohResolver({ mode: 'cloudflare' });
  resolver._putCache('https://1.1.1.1/dns-query|cdn.example|1', 0, [
    { address: '198.51.100.1', family: 4, ttl: 120 },
    { address: '198.51.100.2', family: 4, ttl: 120 },
    { address: '198.51.100.3', family: 4, ttl: 120 },
  ]);
  resolver._putCache('https://1.1.1.1/dns-query|cdn.example|28', 0, []);
  const lookup = resolver.createLookup();
  const pick = () => new Promise((res, rej) => lookup('cdn.example', { family: 4 }, (e, addr) => (e ? rej(e) : res(addr))));
  const seen = [await pick(), await pick(), await pick(), await pick()];
  assert.deepEqual(seen, ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.1']);
});

test('O(1) Limiter preserves strict FIFO order across large waiter batches', async () => {
  const lim = new Limiter(1024 * 1024); // 1 MB/s
  lim.tokens = 0;
  const order = [];
  const tasks = [];
  for (let i = 0; i < 80; i++) {
    tasks.push(lim.take(4096).then(() => order.push(i)));
  }
  await Promise.all(tasks);
  assert.deepEqual(
    order,
    Array.from({ length: 80 }, (_, i) => i)
  );
});
