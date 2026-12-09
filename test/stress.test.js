'use strict';

// Randomized disk latency against live splitting, and a pause/resume soak that
// checks nothing (timers, sockets, listeners, heap) is left behind.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const v8 = require('node:v8');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { Download } = require('../src/core/download');
const { listen } = require('./helpers');

const DATA = crypto.randomBytes(12 * 1024 * 1024 + 777);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-stress-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// A small seeded PRNG so a failure can be replayed.
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

async function serve(t, { chunk = 32 * 1024, pauseMs = 1, data = DATA, rand = null } = {}) {
  const DATA = data;
  const server = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    let pos = m ? +m[1] : 0;
    const end = m && m[2] ? +m[2] : DATA.length - 1;
    if (m) res.writeHead(206, { 'Content-Range': `bytes ${pos}-${end}/${DATA.length}`, 'Content-Length': end - pos + 1 });
    else res.writeHead(200, { 'Content-Length': DATA.length, 'Accept-Ranges': 'bytes' });
    const pump = () => {
      if (res.destroyed) return;
      if (pos > end) return res.end();
      const next = Math.min(end + 1, pos + chunk);
      const ok = res.write(DATA.subarray(pos, next));
      pos = next;
      // With `rand`, each slice waits 0-2x pauseMs so connections finish at uneven times.
      const go = () => setTimeout(pump, rand ? Math.floor(rand() * 2 * pauseMs) : pauseMs);
      if (ok) go();
      else res.once('drain', go);
    };
    pump();
  });
  await listen(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/data.bin`;
}

const record = (url, dir, extra = {}) => ({
  id: 'x',
  url,
  filename: 'data.bin',
  filenameLocked: true,
  dir,
  connections: 8,
  segments: [],
  status: 'paused',
  ...extra,
});

// Make every positioned write take a random 0-29 ms, so splits land while writes are in flight.
function slowDisk(t, rand) {
  const open = fsp.open;
  fsp.open = async (...args) => {
    const fh = await open(...args);
    const writev = fh.writev.bind(fh);
    fh.writev = async (bufs, pos) => {
      await delay(Math.floor(rand() * 30));
      return writev(bufs, pos);
    };
    return fh;
  };
  t.after(() => (fsp.open = open));
}

// Small files start in tail mode, so ranges split again and again while other
// connections have writes in flight: the condition behind the old double count.
for (let seed = 1; seed <= 10; seed++) {
  test(`random write latency while ranges split (seed ${seed}) keeps every byte exact`, async (t) => {
    const rand = rng(seed * 7919);
    slowDisk(t, rand);
    const data = DATA.subarray(0, 1024 * 1024 + Math.floor(rand() * 4 * 1024 * 1024));
    const url = await serve(t, { data, rand, chunk: 16 * 1024 + Math.floor(rand() * 64 * 1024), pauseMs: 3 });
    const dir = tmp();
    const d = new Download(record(url, dir, { connections: 4 + Math.floor(rand() * 13) }));
    // Pause and resume once mid-way: resuming from saved positions must stay exact too.
    const pauseAt = Math.floor(data.length * (0.2 + rand() * 0.5));
    const watcher = setInterval(() => {
      if (d.r.downloaded >= pauseAt && d.running) {
        clearInterval(watcher);
        d.pause();
      }
    }, 5);
    t.after(() => clearInterval(watcher));
    await d.start();
    if (d.r.status === 'paused') {
      assert.ok(d.r.downloaded <= d.r.size);
      await d.start();
    }
    assert.equal(d.r.status, 'completed', d.r.error);
    assert.equal(d.r.downloaded, data.length);
    assert.equal(sha(fs.readFileSync(path.join(dir, 'data.bin'))), sha(data));
  });
}

test('a range split while its write is still on the way to disk counts every byte once', async (t) => {
  // Hold the second write of the first range until another connection has finished
  // and split that range: the exact interleaving behind the old double count.
  const url = await serve(t);
  const dir = tmp();
  const d = new Download(record(url, dir, { connections: 6 }));
  const firstEnd = Math.floor(DATA.length / 6) - 1;
  let firstWrites = 0;
  let splitSeen = false;
  const open = fsp.open;
  fsp.open = async (...args) => {
    const fh = await open(...args);
    const writev = fh.writev.bind(fh);
    fh.writev = async (bufs, pos) => {
      if (pos <= firstEnd && ++firstWrites === 2) {
        const until = Date.now() + 1000;
        while (Date.now() < until && !(d.r.segments[0].end < firstEnd)) await delay(5);
        splitSeen = d.r.segments[0].end < firstEnd || d.r.segments.length > 6;
      }
      return writev(bufs, pos);
    };
    return fh;
  };
  t.after(() => (fsp.open = open));
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(d.r.downloaded, DATA.length);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'data.bin'))), sha(DATA));
  assert.ok(firstWrites >= 2, 'the first range wrote more than once');
  t.diagnostic(`split during held write: ${splitSeen}`);
});

test('200 pause/resume cycles leave no timers, sockets, listeners or heap growth', async (t) => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const url = await serve(t, { chunk: 8 * 1024, pauseMs: 2 });
  const dir = tmp();
  const d = new Download(record(url, dir, { connections: 4 }), { writeBufferBytes: 65536 });

  const handles = () => {
    const counts = {};
    for (const k of process.getActiveResourcesInfo()) counts[k] = (counts[k] || 0) + 1;
    return counts;
  };
  const settle = async () => {
    await delay(50);
    gc();
    await delay(10);
    gc();
  };

  // Warm up (first probe, file creation, JIT) before taking the baseline.
  const cycle = async () => {
    const run = d.start();
    await delay(3);
    d.pause();
    await run;
  };
  for (let i = 0; i < 10; i++) await cycle();
  await settle();
  const base = { heap: process.memoryUsage().heapUsed, handles: handles() };

  for (let i = 0; i < 200 && d.r.status !== 'completed'; i++) await cycle();
  await settle();

  const now = handles();
  for (const k of ['Timeout', 'TCPSocketWrap', 'FileHandle']) {
    assert.ok((now[k] || 0) <= (base.handles[k] || 0) + 1, `${k}: ${base.handles[k] || 0} -> ${now[k] || 0}`);
  }
  for (const ev of ['update', 'done', 'failed', 'retry']) assert.ok(d.listenerCount(ev) <= 1, ev);
  assert.equal(d.fh, null, 'file handle released');
  assert.equal(d.abort, null);
  assert.equal(d.workers.size, 0);
  for (const s of d.r.segments) assert.ok(!('active' in s) && !('inflight' in s), 'runtime fields cleared');
  // Compaction keeps the list short however many times it was split.
  assert.ok(d.r.segments.length <= 8, `segments: ${d.r.segments.length}`);
  const grew = process.memoryUsage().heapUsed - base.heap;
  assert.ok(grew < 8 * 1024 * 1024, `heap grew ${(grew / 1048576).toFixed(1)} MB`);

  // And it still finishes correctly afterwards.
  if (d.r.status !== 'completed') await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'data.bin'))), sha(DATA));
});
