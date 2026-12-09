'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { Manager } = require('../src/core/manager');
const { Download } = require('../src/core/download');
const { request } = require('../src/core/http');
const { extractUrls } = require('../src/core/rules');
const { DohResolver, QTYPE_A, destroyDohAgents } = require('../src/core/dns');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-bug-'));

async function serve(t, handler) {
  const server = http.createServer(handler);
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('redownload awaits active download stop before deleting part file and restarting', async (t) => {
  const payload = crypto.randomBytes(256 * 1024);
  let hits = 0;
  let stalledRes = null;
  const base = await serve(t, (req, res) => {
    hits++;
    if (hits === 1) {
      res.writeHead(206, { 'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`, 'Content-Length': payload.length });
      res.write(payload.subarray(0, 32 * 1024));
      stalledRes = res;
      return;
    }
    res.writeHead(206, { 'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`, 'Content-Length': payload.length });
    res.end(payload);
  });

  const dlDir = tmp();
  const m = new Manager({ dataDir: tmp(), downloadDir: dlDir });
  t.after(() => clearTimeout(m._saveTimer));

  const v = m.add({ url: `${base}/file.bin`, dir: dlDir, filename: 'file.bin', connections: 1 });
  const d = m.get(v.id);
  const firstRun = d.start();
  while (!stalledRes) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));

  const done = new Promise((resolve) => d.once('done', resolve));
  await m.redownload(v.id);
  await firstRun;
  await done;

  assert.equal(d.r.status, 'completed', d.r.error);
  assert.deepEqual(fs.readFileSync(d.finalPath()), payload);
});

test('cross-origin redirects strip Authorization and Cookie headers', async (t) => {
  let receivedHeaders = null;
  const targetBase = await serve(t, (req, res) => {
    receivedHeaders = req.headers;
    res.writeHead(200, { 'Content-Length': '2' });
    res.end('ok');
  });
  const originBase = await serve(t, (_req, res) => {
    res.writeHead(302, { Location: `${targetBase}/dest` });
    res.end();
  });

  const { res } = await request(`${originBase}/start`, {
    cookies: 'session=topsecret',
    auth: { user: 'alice', pass: 'hunter2' },
    timeout: 5000,
  });
  res.resume();
  assert.equal(receivedHeaders.cookie, undefined, 'Cookie stripped on cross-origin redirect');
  assert.equal(receivedHeaders.authorization, undefined, 'Authorization stripped on cross-origin redirect');
});

test('0-byte unknown-length downloads complete cleanly without missing-ranges error', async (t) => {
  const base = await serve(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end();
  });
  const dir = tmp();
  const d = new Download(
    { id: 'zero', url: `${base}/empty.txt`, filename: 'empty.txt', filenameLocked: true, dir, connections: 4, segments: [], status: 'paused' },
    { timeout: 5000 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(d.r.size, 0);
  assert.equal(fs.statSync(path.join(dir, 'empty.txt')).size, 0);
});

test('reorderQueue crosses priority tiers when moving an item to top', (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));

  const hi = m.add({ url: 'https://example.com/high.zip', queueId: 'main', priority: 1 });
  const norm = m.add({ url: 'https://example.com/normal.zip', queueId: 'main', priority: 0 });
  m.reorderQueue('main', norm.id, 'top');
  assert.equal(m._queueMembers('main')[0].id, norm.id);
  assert.equal(m.get(norm.id).r.priority, 1);
  assert.equal(m._queueMembers('main')[1].id, hi.id);
});

test('extractUrls ignores unsupported ftp:// links and keeps http/https links', () => {
  const urls = extractUrls('ftp://files.example.com/a.zip https://ok.example.com/b.zip http://ok2.example/c.bin');
  assert.deepEqual(urls, ['https://ok.example.com/b.zip', 'http://ok2.example/c.bin']);
});

test('DoH caches NXDOMAIN responses briefly to avoid repeated queries', async (t) => {
  let queries = 0;
  const base = await serve(t, (req, res) => {
    queries++;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const q = Buffer.concat(chunks);
      const reply = Buffer.from(q);
      // QR=1 (0x8000), RD=1 (0x0100), RA=1 (0x0080), RCODE=3 (NXDOMAIN)
      reply.writeUInt16BE(0x8183, 2);
      res.writeHead(200, { 'Content-Type': 'application/dns-message', 'Content-Length': reply.length });
      res.end(reply);
    });
  });

  const resolver = new DohResolver({ mode: 'custom', customUrl: `${base}/dns-query`, allowHttp: true });
  t.after(() => destroyDohAgents());
  const r1 = await resolver._queryType(`${base}/dns-query`, 'nope.invalid', QTYPE_A);
  const r2 = await resolver._queryType(`${base}/dns-query`, 'nope.invalid', QTYPE_A);
  assert.equal(r1.rcode, 3);
  assert.equal(r2.rcode, 3);
  assert.equal(queries, 1, 'second NXDOMAIN served from negative cache');
});
