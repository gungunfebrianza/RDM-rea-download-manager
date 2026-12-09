'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { MediaTools, MediaJob, buildOptions, parseProgress, netscapeCookies, assertWebUrl, MARK } = require('../src/core/media');
const { startCaptureServer } = require('../src/main/capture-server');

test('progress lines', () => {
  assert.deepStrictEqual(parseProgress(`${MARK}downloading|1024|4096|NA|512.5|137`), {
    status: 'downloading',
    downloaded: 1024,
    total: 4096,
    speed: 512.5,
    format: '137',
  });
  // HLS: only an estimate is known
  assert.strictEqual(parseProgress(`${MARK}downloading|10|NA|900|NA|hls-720`).total, 900);
  assert.strictEqual(parseProgress('[download] 10% of 5MiB'), null);
});

test('quality options', () => {
  const info = {
    formats: [
      { format_id: '18', ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a', height: 360, tbr: 600, filesize: 10 },
      { format_id: '137', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 1080, tbr: 4000, filesize: 100 },
      { format_id: '136', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 720, tbr: 2000, filesize: 50 },
      { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', abr: 128, filesize: 5 },
      { format_id: 'drm', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 2160, has_drm: true },
    ],
  };
  const full = buildOptions(info, true);
  assert.deepStrictEqual(full.map((o) => o.label), ['1080p', '720p', '360p', 'Audio only (m4a)']);
  assert.strictEqual(full[0].format, 'bv*[height<=1080]+ba/b[height<=1080]');
  assert.strictEqual(full[0].size, 105); // video + best audio
  // Without ffmpeg only single-file formats can be offered.
  const single = buildOptions(info, false);
  assert.deepStrictEqual(single.map((o) => o.label), ['360p', 'Audio only (m4a)']);
  // No video size known: no estimate at all.
  const noSize = buildOptions({ formats: [{ vcodec: 'vp9', acodec: 'none', height: 240 }, { vcodec: 'none', acodec: 'opus', abr: 50, filesize: 9 }] }, true);
  assert.strictEqual(noSize[0].size, 0);
  assert.strictEqual(single[0].format, 'b[height<=360]');
});

test('cookies file and URL checks', () => {
  const txt = netscapeCookies([
    { domain: '.example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1900000000.5, name: 'sid', value: 'a\tb' },
    { domain: 'host.example', name: 'x', value: '1' },
  ]);
  const lines = txt.trim().split('\n');
  assert.strictEqual(lines[1], '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1900000000\tsid\ta b');
  assert.strictEqual(lines[2], 'host.example\tFALSE\t/\tFALSE\t0\tx\t1');
  assert.throws(() => assertWebUrl('file:///C:/Windows/win.ini'));
  assert.throws(() => assertWebUrl('-o evil'));
  assert.strictEqual(assertWebUrl('https://a.example/v?x=1'), 'https://a.example/v?x=1');
});

test('yt-dlp arguments end the options before the address', () => {
  const job = new MediaJob(
    { id: '1', url: 'https://example.com/--exec=calc', dir: 'C:\\dl', format: 'b', referer: 'https://r.example/', speedLimit: 2048 },
    { tools: { ffmpeg: () => null } }
  );
  const a = job.args(null);
  assert.strictEqual(a[a.length - 2], '--');
  assert.strictEqual(a[a.length - 1], 'https://example.com/--exec=calc');
  assert.ok(a.includes('--referer'));
  assert.strictEqual(a[a.indexOf('-r') + 1], '2048');
});

test('capture server forwards /media from the extension only', async (t) => {
  const got = [];
  // Port 0: the OS picks a free port. A random fixed port can collide with an
  // ephemeral port in use, and a swallowed listen error would hang the test.
  let listenErr = null;
  const server = startCaptureServer(0, { ping: () => ({}), add: async () => ({}), links: async () => ({}), media: async (p) => (got.push(p), { ok: true }) }, (e) => (listenErr = e));
  await new Promise((resolve, reject) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
    server.once('error', () => reject(listenErr));
  });
  t.after(() => server.close());
  const { port } = server.address();
  const call = (origin) =>
    fetch(`http://127.0.0.1:${port}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify({ kind: 'page', pageUrl: 'https://www.youtube.com/watch?v=x' }),
    });
  assert.strictEqual((await call('chrome-extension://abc')).status, 200);
  assert.strictEqual((await call('https://evil.example')).status, 403);
  assert.strictEqual(got.length, 1);
});

// End to end with the real yt-dlp, against a local server. Skipped when yt-dlp is missing.
test('yt-dlp job downloads a direct video file', async (t) => {
  const tools = new MediaTools(path.join(os.tmpdir(), `rdm-tools-${process.pid}`));
  if (!tools.ytdlp()) return t.skip('yt-dlp not installed');
  const data = crypto.randomBytes(3 * 1024 * 1024);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length });
    res.end(data);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-media-'));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const job = new MediaJob(
    { id: 'e2e', url: `http://127.0.0.1:${server.address().port}/clip.mp4`, dir, filename: 'clip.mp4', format: 'best', status: 'paused', downloaded: 0, size: -1 },
    { tools }
  );
  await job.start();
  assert.strictEqual(job.r.status, 'completed', job.r.error || '');
  assert.ok(job.r.filePath && fs.existsSync(job.r.filePath), 'final file reported');
  assert.ok(fs.readFileSync(job.r.filePath).equals(data), 'bytes match');
});
