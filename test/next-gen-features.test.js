'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { listen, fakeChrome } = require('./helpers');
const { Download } = require('../src/core/download');
const { detectWafBlock } = require('../src/core/http');
const { buildMuxArgs, attachExternalSubtitles } = require('../src/core/media');
const { Manager } = require('../src/core/manager');
const { startCaptureServer, sanitizeAddItem } = require('../src/main/capture-server');
const { createCaptureHandlers } = require('../src/main/capture-handlers');
const contract = require('../src/shared/bridge-contract');

const BG_CODE = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-next-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('bridge-contract parses checksums, normalizes throttle state and site profiles', () => {
  const sha = 'a'.repeat(64);
  const md5 = 'b'.repeat(32);
  assert.deepEqual(contract.parseExpectedChecksum(`sha256:${sha}`), { algorithm: 'sha256', expected: sha });
  assert.deepEqual(contract.parseExpectedChecksum(md5), { algorithm: 'md5', expected: md5 });
  assert.equal(contract.parseExpectedChecksum('not-a-hash'), null);

  assert.deepEqual(contract.normalizeThrottleState({ tempThrottle: { limitKB: 512.9, until: 1000 }, scheduledActive: 1, effectiveLimitKB: 512 }), {
    tempThrottle: { limitKB: 512, until: 1000 },
    scheduledActive: true,
    effectiveLimitKB: 512,
  });

  const prof = contract.normalizeSiteProfile({ host: 'CDN.Example.com', queueId: 'main', quality: '1080', maxConnections: 99, captureExts: ['EPUB'], skipCapture: true, hideVideoBtn: true, allowAuth: true });
  assert.equal(prof.site, 'cdn.example.com');
  assert.equal(prof.maxConnections, 32);
  assert.deepEqual(prof.captureExts, ['epub']);
  assert.equal(prof.skipCapture, true);
  assert.equal(prof.hideVideoBtn, true);
  assert.equal(prof.allowAuth, true);
});

test('Download uses injectable monotonic clock, detects WAF 403, and strips extraHeaders on cross-origin redirect', async (t) => {
  const dir = tmpDir(t);
  // 1. WAF 403 detection
  assert.equal(detectWafBlock(403, { 'content-type': 'text/html; charset=utf-8', server: 'cloudflare' }), true);
  assert.equal(detectWafBlock(403, { 'content-type': 'application/octet-stream' }), false);

  const wafSrv = http.createServer((_req, res) => {
    res.writeHead(403, { 'Content-Type': 'text/html', Server: 'cloudflare', 'CF-Mitigated': 'challenge' });
    res.end('<html>Just a moment...</html>');
  });
  const wafPort = await listen(wafSrv);
  t.after(() => wafSrv.close());

  let fakeNow = 1000;
  const d = new Download(
    { id: 'waf-1', url: `http://127.0.0.1:${wafPort}/file.zip`, filename: 'file.zip', dir, connections: 1, segments: [], status: 'paused' },
    { clock: { now: () => fakeNow, setTimeout, clearTimeout }, timeout: 5000 }
  );
  await d.start();
  assert.equal(d.r.status, 'error');
  assert.equal(d.r.wafBlocked, true);
  assert.match(d.r.error, /site protection|Download via Browser/i);

  // 2. Monotonic clock used for speed sampling
  fakeNow = 5000;
  assert.equal(d._now(), 5000);

  // 3. extraHeaders forwarded same-origin and stripped cross-origin
  const seenHeaders = [];
  const targetSrv = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    const body = Buffer.from('hello world');
    res.writeHead(200, { 'Content-Length': body.length });
    res.end(body);
  });
  const targetPort = await listen(targetSrv);
  t.after(() => targetSrv.close());

  const redirSrv = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/final.bin` });
    res.end();
  });
  const redirPort = await listen(redirSrv);
  t.after(() => redirSrv.close());

  const d2 = new Download(
    {
      id: 'hdr-1',
      url: `http://127.0.0.1:${redirPort}/start.bin`,
      filename: 'final.bin',
      dir,
      connections: 1,
      segments: [],
      extraHeaders: { 'sec-ch-ua-platform': '"Windows"', 'accept-language': 'en-US' },
      status: 'paused',
    },
    { timeout: 5000 }
  );
  await d2.start();
  assert.equal(d2.r.status, 'completed');
  assert.equal(seenHeaders[0]['sec-ch-ua-platform'], '"Windows"');
  assert.equal(seenHeaders[1]['sec-ch-ua-platform'], undefined, 'extraHeaders stripped on cross-origin redirect');
});

test('expectedChecksum from /add auto-verifies downloaded file on completion', async (t) => {
  const dir = tmpDir(t);
  const payload = Buffer.from('verified-release-binary-content');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');

  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  });
  const port = await listen(srv);
  t.after(() => srv.close());

  const clean = sanitizeAddItem({
    url: `http://127.0.0.1:${port}/release.bin`,
    expectedChecksum: `sha256:${sha}`,
    extraHeaders: { 'sec-ch-ua-platform': '"Windows"', 'x-evil': 'nope' },
  });
  assert.deepEqual(clean.expectedChecksum, { algorithm: 'sha256', expected: sha });
  assert.deepEqual(clean.extraHeaders, { 'sec-ch-ua-platform': '"Windows"' });

  const m = new Manager({ dataDir: dir, downloadDir: dir });
  t.after(() => clearTimeout(m._saveTimer));
  const doneChecksum = new Promise((resolve) => m.once('checksum', resolve));
  m.add({ url: clean.url, expectedChecksum: clean.expectedChecksum, start: 'now' });
  const v = await doneChecksum;
  assert.equal(v.checksum.status, 'ok');
  assert.equal(v.checksum.expected, sha);
  assert.equal(v.checksum.actual, sha);
});

test('live SSE /events stream pushes downloads, throttle, profiles, and browser-fallback events; profiles round-trip', async (t) => {
  const dir = tmpDir(t);
  const m = new Manager({ dataDir: dir, downloadDir: dir });
  t.after(() => clearTimeout(m._saveTimer));
  const handlers = createCaptureHandlers({
    manager: m,
    ui: { version: '0.4.0', showWindow() {}, emit() {}, openFile: async () => {}, showInFolder: async () => {} },
  });
  const server = startCaptureServer(0, handlers, () => {});
  const port = await new Promise((resolve) => server.once('listening', () => resolve(server.address().port)));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  // Connect to GET /events SSE stream
  const events = [];
  const sseRes = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events' }, resolve);
    req.on('error', reject);
  });
  t.after(() => sseRes.destroy());

  let buf = '';
  const waitForEvent = (name) =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Timed out waiting for SSE ${name}`)), 3000);
      const check = () => {
        const hit = events.find((e) => e.event === name);
        if (hit) {
          clearTimeout(deadline);
          resolve(hit.data);
        }
      };
      sseRes.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const f of frames) {
          let ev = 'message';
          const dataLines = [];
          for (const line of f.split(/\r?\n/)) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) events.push({ event: ev, data: JSON.parse(dataLines.join('\n')) });
        }
        check();
      });
      check();
    });

  const initial = await waitForEvent('downloads');
  assert.ok(Array.isArray(initial.items));

  const throttleP = waitForEvent('throttle');
  m.setTemporaryThrottle(512, 15);
  const throttleEv = await throttleP;
  assert.equal(throttleEv.effectiveLimitKB, 512);
  m.setTemporaryThrottle(0, 0);

  const v = m.add({ url: 'https://blocked.test/app.exe' });
  const fbP = waitForEvent('browser-fallback');
  m.requestBrowserFallback(v.id);
  const fbEv = await fbP;
  assert.equal(fbEv.url, 'https://blocked.test/app.exe');

  // Unified Site Profiles export & import round-trip
  const imp = m.importSiteProfiles([
    { site: 'cdn.test', queueId: 'main', quality: '1080', maxConnections: 6, captureExts: ['epub'], skipCapture: false },
    { site: 'skip.test', skipCapture: true },
  ]);
  assert.equal(imp.count, 2);
  const exp = m.exportSiteProfiles();
  assert.equal(exp.profiles.length, 2);
  assert.equal(exp.profiles.find((p) => p.site === 'skip.test').skipCapture, true);
  assert.equal(exp.profiles.find((p) => p.site === 'cdn.test').maxConnections, 6);
});

test('subtitle fusion builds ffmpeg mux args and saves clean sidecars when ffmpeg is absent', async (t) => {
  const dir = tmpDir(t);
  const args = buildMuxArgs('/tmp/movie.mp4', ['/tmp/movie.vtt'], '/tmp/movie.rdmmux.mp4');
  assert.ok(args.includes('mov_text'));
  assert.ok(args.includes('/tmp/movie.vtt'));

  const subSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/vtt' });
    res.end('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello world\n');
  });
  const port = await listen(subSrv);
  t.after(() => subSrv.close());

  const videoPath = path.join(dir, 'clip.mp4');
  fs.writeFileSync(videoPath, 'fake-mp4');
  const res = await attachExternalSubtitles(
    { filePath: videoPath, subtitles: [{ url: `http://127.0.0.1:${port}/en.vtt`, label: 'en' }] },
    null
  );
  assert.equal(res.muxed, false);
  assert.equal(res.saved.length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'clip.vtt')));
});

test('extension clears POST->302 GET redirects and auto-throttles during meeting/audible tabs', async () => {
  const appPosts = [];
  const fake = fakeChrome({
    local: { token: 'tok', autoGentleMedia: true, autoGentleKB: 512 },
    version: '0.4.0',
    overrides: {
      tabs: {
        query: async () => [{ id: 1, url: 'https://meet.google.com/abc-defg-hij', audible: true }],
      },
    },
  });
  const sandbox = {
    chrome: fake.chrome,
    URL,
    Set,
    Map,
    RegExp,
    Object,
    Array,
    Promise,
    String,
    Number,
    Math,
    Date,
    console,
    setTimeout,
    clearTimeout,
    AbortSignal,
    navigator: { userAgent: 'Chrome/120 Windows', language: 'en-US' },
    fetch: async (url, opts) => {
      const p = new URL(url).pathname;
      if (p === '/app') {
        appPosts.push(JSON.parse(opts.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (p === '/ping') {
        return { ok: true, status: 200, json: async () => ({ app: 'rea-dm', version: '0.4.0', protocol: 2, paired: true, stats: { active: 1, speed: 100000, progress: 0.2 }, capture: {} }) };
      }
      throw new Error(`unexpected ${p}`);
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(BG_CODE, sandbox);
  await new Promise((r) => setImmediate(r));

  // POST -> 302 redirect clears posted block so resulting GET asset is captured
  sandbox.rememberPost({ method: 'POST', url: 'https://portal.test/export' });
  const cfg = { captureEnabled: true, captureExts: ['zip'], captureMinSizeKB: 0, captureSkipSites: [] };
  assert.equal(sandbox.decide({ url: 'https://portal.test/export', filename: 'data.zip', totalBytes: 1000 }, cfg).capture, false);
  sandbox.clearPostRedirect({ statusCode: 302, url: 'https://portal.test/export', redirectUrl: 'https://cdn.test/data.zip' });
  assert.equal(sandbox.decide({ url: 'https://portal.test/export', finalUrl: 'https://cdn.test/data.zip', filename: 'data.zip', totalBytes: 1000 }, cfg).capture, true);

  // Auto-gentle throttles when a meeting/audible tab exists and downloads are active
  sandbox.applyDownloadsSnapshot({ stats: { active: 1, speed: 500000, progress: 0.3 }, items: [], throttle: { effectiveLimitKB: 0 } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(appPosts.some((b) => b.action === 'throttle' && b.limitKB === 512), 'auto-gentle applied 512 KB/s limit');
});
