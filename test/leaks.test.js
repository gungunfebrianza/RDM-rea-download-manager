'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { getEventListeners } = require('node:events');
const { request } = require('../src/core/http');
const { Download } = require('../src/core/download');
const { Manager } = require('../src/core/manager');
const { MediaJob, MediaTools, sweepCookieFiles } = require('../src/core/media');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-leak-'));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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

test('a finished request leaves no abort listener behind', async (t) => {
  const url = await serve(t, (_q, s) => s.end('ok'));
  const ac = new AbortController();
  for (let i = 0; i < 5; i++) {
    const { res } = await request(url, { signal: ac.signal });
    res.resume();
    await new Promise((r) => res.on('close', r));
  }
  await delay(20);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
});

test('aborting still cuts a response that is stalled mid-body', async (t) => {
  const url = await serve(t, (_q, s) => {
    s.writeHead(200, { 'Content-Length': 100 });
    s.write('partial');
  });
  const ac = new AbortController();
  const { res } = await request(url, { signal: ac.signal });
  res.on('error', () => {});
  res.resume();
  const closed = new Promise((r) => res.on('close', r));
  ac.abort();
  await Promise.race([closed, delay(1000).then(() => assert.fail('response stayed open'))]);
});

test('retry waits leave no abort listeners on the download signal', async (t) => {
  const body = Buffer.alloc(3000, 1);
  let hits = 0;
  const url = await serve(t, (q, s) => {
    hits++;
    const from = +(/bytes=(\d+)/.exec(q.headers.range || '')?.[1] || 0);
    s.writeHead(206, { 'Content-Range': `bytes ${from}-2999/3000`, 'Content-Length': 3000 - from });
    if (hits <= 3) s.write(body.subarray(from, from + 500), () => s.destroy());
    else s.end(body.subarray(from));
  });
  const d = new Download(record(url, tmp()), { timeout: 3000 });
  let peak = 0;
  const watch = setInterval(() => {
    if (d.abort) peak = Math.max(peak, getEventListeners(d.abort.signal, 'abort').length);
  }, 50);
  await d.start();
  clearInterval(watch);
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.ok(peak <= 2, `peak listeners ${peak}`); // one request plus one retry wait
});

test('a name taken during the download does not strand the part file', async (t) => {
  const dir = tmp();
  let finish;
  const url = await serve(t, (_q, s) => {
    s.writeHead(206, { 'Content-Range': 'bytes 0-9/10', 'Content-Length': 10 });
    s.write('12345');
    finish = () => s.end('67890');
  });
  const d = new Download(record(url, dir), { timeout: 3000 });
  const run = d.start();
  while (!finish) await delay(10);
  await delay(50);
  fs.writeFileSync(path.join(dir, 'file.bin'), 'someone else');
  finish();
  await run;
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['file (1).bin', 'file.bin']);
});

test('a setup failure after the probe closes the open connection', async (t) => {
  const base = tmp();
  fs.writeFileSync(path.join(base, 'blocker'), '');
  let closed = false;
  const url = await serve(t, (_q, s) => {
    s.on('close', () => (closed = true));
    s.writeHead(206, { 'Content-Range': 'bytes 0-99/100', 'Content-Length': 100 });
    s.write('x');
  });
  const d = new Download(record(url, path.join(base, 'blocker', 'sub')), { timeout: 30000 });
  await d.start();
  assert.equal(d.r.status, 'error');
  await delay(200);
  assert.ok(closed, 'socket stayed open');
});

test('a media job cannot start twice while it is still preparing', async () => {
  const job = new MediaJob(
    { id: 'm', dir: tmp(), url: 'https://example.com/' },
    { tools: { ytdlp: () => 'yt-dlp', ffmpeg: () => null } }
  );
  let runs = 0;
  job._run = async () => {
    runs++;
  };
  const first = job.start();
  assert.equal(job.running, true);
  await Promise.all([first, job.start()]);
  assert.equal(runs, 1);
  assert.equal(job.running, false);
});

test('a media job paused while preparing never launches yt-dlp', async () => {
  const job = new MediaJob(
    { id: 'm', dir: tmp(), url: 'https://example.com/' },
    { tools: { ytdlp: () => process.execPath, ffmpeg: () => null } }
  );
  let launched = false;
  const realRun = job._run.bind(job);
  job._run = (bin, args) => {
    const p = realRun(bin, args);
    launched = !!job.proc;
    return p;
  };
  const run = job.start();
  job.pause();
  await run;
  assert.equal(job.r.status, 'paused');
  assert.equal(launched, false);
});

test('a failed tool download leaves no partial file', async (t) => {
  const url = await serve(t, (_q, s) => {
    s.writeHead(200, { 'Content-Length': 1000 });
    s.write('partial', () => s.destroy());
  });
  const dir = tmp();
  const file = path.join(dir, 'tool.tmp');
  await assert.rejects(new MediaTools(dir)._fetch(url, file, 'ytdlp'));
  await delay(20);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('completed records are saved without credentials', (t) => {
  const dataDir = tmp();
  const m = new Manager({ dataDir, downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const done = m.add({ url: 'https://example.com/a.zip', cookies: 'session=secret', auth: { user: 'u', pass: 'p' } });
  const open = m.add({ url: 'https://example.com/b.zip', cookies: 'session=keep' });
  m.get(done.id).r.status = 'completed';
  m.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8'));
  const by = (id) => saved.find((r) => r.id === id);
  assert.equal(by(done.id).cookies, undefined);
  assert.equal(by(done.id).auth, undefined);
  assert.equal(by(open.id).cookies, 'session=keep'); // still needed to finish
  assert.equal(m.get(done.id).r.cookies, 'session=secret'); // redownload this session works
});

test('stale cookie files are swept, recent ones stay', async () => {
  const dir = tmp();
  const stale = path.join(dir, 'rdm-cookies-old.txt');
  const fresh = path.join(dir, 'rdm-cookies-new.txt');
  const other = path.join(dir, 'unrelated.txt');
  for (const f of [stale, fresh, other]) fs.writeFileSync(f, 'x');
  const past = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(stale, past, past);
  fs.utimesSync(other, past, past);
  await sweepCookieFiles(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['rdm-cookies-new.txt', 'unrelated.txt']);
});
