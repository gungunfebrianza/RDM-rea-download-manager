'use strict';

// Accounting invariants, damaged-list recovery, segment compaction, temp-file
// cleanup, import limits and tool checksums.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sanitizeSegments, compactSegments, checkAccounting } = require('../src/core/download');
const { writeAtomic, writeAtomicAsync, sweepTemp } = require('../src/core/safefile');
const { Manager, MAX_IMPORT_URLS } = require('../src/core/manager');
const { checksumFor } = require('../src/core/media');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-hard-'));

test('sanitizeSegments accepts a valid list and clamps positions', () => {
  const out = sanitizeSegments(
    [
      { start: 50, end: 99, pos: 500 }, // pos past end: clamp to end + 1
      { start: 0, end: 49, pos: -3 }, // pos before start: clamp to start
    ],
    100
  );
  assert.deepEqual(out, [
    { start: 0, end: 49, pos: 0 },
    { start: 50, end: 99, pos: 100 },
  ]);
});

test('sanitizeSegments rejects lists that would leave holes or overlaps', () => {
  const size = 100;
  const bad = [
    [{ start: 0, end: 49, pos: 0 }], // does not reach the end
    [{ start: 10, end: 99, pos: 10 }], // does not start at 0
    [
      { start: 0, end: 49, pos: 0 },
      { start: 60, end: 99, pos: 60 }, // gap 50..59
    ],
    [
      { start: 0, end: 59, pos: 0 },
      { start: 50, end: 99, pos: 50 }, // overlap
    ],
    [{ start: 0, end: 99, pos: 'x' }],
    [null],
    [],
  ];
  for (const segs of bad) assert.equal(sanitizeSegments(segs, size), null, JSON.stringify(segs));
});

test('a damaged saved list restarts from zero instead of resuming with a hole', async () => {
  const dir = tmp();
  const { Download } = require('../src/core/download');
  const d = new Download({
    id: 'x',
    url: 'http://127.0.0.1:9/none',
    dir,
    filename: 'f.bin',
    size: 100,
    resumable: true,
    downloaded: 60,
    segments: [
      { start: 0, end: 49, pos: 50 },
      { start: 60, end: 99, pos: 70 },
    ],
  });
  fs.writeFileSync(path.join(dir, 'f.bin.rdmpart'), Buffer.alloc(100));
  await d.start(); // fails to connect, but only after resetting the list
  assert.equal(d.r.downloaded, 0);
  assert.notEqual(d.r.status, 'completed');
});

test('compactSegments folds finished ranges into the next one', () => {
  const segs = [
    { start: 0, end: 9, pos: 10 }, // done
    { start: 10, end: 19, pos: 20 }, // done
    { start: 20, end: 29, pos: 25 }, // partial
    { start: 30, end: 39, pos: 40 }, // done, last: stays
  ];
  const before = segs.reduce((n, s) => n + s.pos - s.start, 0);
  compactSegments(segs);
  assert.deepEqual(segs, [
    { start: 0, end: 29, pos: 25 },
    { start: 30, end: 39, pos: 40 },
  ]);
  assert.equal(
    segs.reduce((n, s) => n + s.pos - s.start, 0),
    before,
    'byte count is unchanged'
  );
});

test('compactSegments never removes a range a worker still holds', () => {
  const busy = { start: 0, end: 9, pos: 10 };
  const segs = [busy, { start: 10, end: 19, pos: 10 }];
  compactSegments(segs, (s) => s === busy);
  assert.equal(segs.length, 2);
  segs[0].active = true;
  compactSegments(segs);
  assert.equal(segs.length, 2);
});

test('checkAccounting catches a double count', () => {
  const r = { size: 100, downloaded: 30, segments: [{ start: 0, end: 99, pos: 30 }] };
  checkAccounting(r);
  r.downloaded = 31;
  assert.throws(() => checkAccounting(r), /drifted/);
  r.downloaded = 30;
  r.segments[0].pos = 101;
  assert.throws(() => checkAccounting(r), /accounting broken/);
});

test('a stale temp file cannot break the next save, and is swept on load', async () => {
  const dir = tmp();
  const file = path.join(dir, 'downloads.json');
  // The old fixed temp name is blocked (here by a directory), as a crash or a scanner could leave it.
  const legacy = file + '.tmp';
  fs.mkdirSync(legacy); // a directory where the old code wanted to write a file
  writeAtomic(file, '[1]');
  await writeAtomicAsync(file, '[2]');
  assert.equal(fs.readFileSync(file, 'utf8'), '[2]');
  fs.rmdirSync(legacy);

  const stale = `${file}.123-dead.tmp`;
  const fresh = `${file}.456-beef.tmp`;
  fs.writeFileSync(stale, 'x');
  fs.writeFileSync(fresh, 'x');
  const old = new Date(Date.now() - 5 * 60000);
  fs.utimesSync(stale, old, old);
  assert.equal(sweepTemp(file), 1);
  assert.ok(!fs.existsSync(stale));
  assert.ok(fs.existsSync(fresh), 'a temp file that may belong to a write in progress stays');
  assert.deepEqual(
    fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')),
    [path.basename(fresh)]
  );
});

test('an import above the URL limit is refused as a whole', async (t) => {
  const root = tmp();
  const mgr = new Manager({ dataDir: path.join(root, 'data'), downloadDir: path.join(root, 'dl') });
  mgr.load();
  t.after(() => mgr.shutdown());
  const text = Array.from({ length: MAX_IMPORT_URLS + 1 }, (_, i) => `http://example.invalid/f${i}.zip`).join('\n');
  assert.throws(() => mgr.importText(text), /at most/);
  assert.equal(mgr.items.size, 0);
});

test('checksumFor reads sha256sum listings', () => {
  const h1 = 'a'.repeat(64);
  const h2 = 'B'.repeat(64);
  const listing = `${h1}  yt-dlp\r\n${h2} *yt-dlp.exe\nnot a line\n`;
  assert.equal(checksumFor(listing, 'yt-dlp'), h1);
  assert.equal(checksumFor(listing, 'yt-dlp.exe'), h2.toLowerCase());
  assert.equal(checksumFor(listing, 'yt-dlp_linux'), null);
});

test('a tool whose checksum does not match is refused and removed', async (t) => {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const { MediaTools } = require('../src/core/media');
  const body = Buffer.from('pretend binary');
  const good = crypto.createHash('sha256').update(body).digest('hex');
  let sums = `${good}  tool.bin\n`;
  const server = http.createServer((q, s) => {
    if (q.url === '/sums') return s.end(sums);
    s.writeHead(200, { 'Content-Length': body.length });
    s.end(body);
  });
  await listen(server);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = tmp();
  const tools = new MediaTools(dir);
  const file = path.join(dir, 'tool.bin');

  await tools._fetchVerified(`${base}/bin`, file, 'tool', `${base}/sums`, 'tool.bin');
  assert.deepEqual(fs.readFileSync(file), body);
  fs.rmSync(file);

  sums = `${'0'.repeat(64)}  tool.bin\n`;
  await assert.rejects(tools._fetchVerified(`${base}/bin`, file, 'tool', `${base}/sums`, 'tool.bin'), /Checksum mismatch/);
  assert.ok(!fs.existsSync(file));

  sums = `${good}  other.bin\n`;
  await assert.rejects(tools._fetchVerified(`${base}/bin`, file, 'tool', `${base}/sums`, 'tool.bin'), /No published checksum/);
  assert.ok(!fs.existsSync(file));
});
