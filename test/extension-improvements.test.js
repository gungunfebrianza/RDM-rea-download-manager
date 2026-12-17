'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fakeChrome } = require('./helpers');
const { Manager } = require('../src/core/manager');
const { createCaptureHandlers, summary } = require('../src/main/capture-handlers');
const { sanitizeAppAction, sanitizeControl, sanitizeSiteRule, sanitizeLinks } = require('../src/main/capture-server');

const BG_CODE = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function loadBg({ local = {}, session = {}, overrides = {}, fetchImpl } = {}) {
  const fake = fakeChrome({ local, session, version: '0.4.0', overrides });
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
    navigator: { userAgent: 'Chrome/120 Windows' },
    fetch: fetchImpl || (() => Promise.reject(new Error('offline'))),
  };
  vm.createContext(sandbox);
  vm.runInContext(BG_CODE, sandbox);
  return { sandbox, ...fake };
}

function sendMsg(listeners, msg, sender = {}) {
  return new Promise((resolve) => {
    listeners['runtime.onMessage'](msg, { id: 'ext', ...sender }, resolve);
  });
}

test('embedded video handoff preserves the player referer and falls back to the frame page', async () => {
  const sent = [];
  const { sandbox, listeners } = loadBg({
    local: { token: 'tok', autoLaunch: false },
    overrides: { cookies: { getAll: async () => [] } },
    fetchImpl: async (url, opts) => {
      if (new URL(url).pathname === '/ping') return { ok: true, status: 200, json: async () => ({ app: 'rea-dm', protocol: 2, paired: true, capture: {} }) };
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  const sender = { tab: { id: 42, url: 'https://outer.example/watch', title: 'Video' }, url: 'https://player.example/embed/123' };
  for (const msg of [
    { type: 'videoButton', src: 'https://cdn.example/video.mp4' },
    { type: 'videoButton', item: { kind: 'hls', url: 'https://cdn.example/master.m3u8' } },
  ]) {
    const result = await sendMsg(listeners, msg, sender);
    assert.equal(result.ok, true);
    assert.equal(sent.at(-1).referer, sender.url);
    assert.equal(sent.at(-1).pageUrl, sender.tab.url);
  }
  const fallback = await sandbox.pickForTab(sender.tab, sender.url, 'blob:https://player.example/id');
  assert.equal(fallback.kind, 'page');
  assert.equal(fallback.pageUrl, sender.url, 'extract the embedded player instead of the wrapper page');
});

test('dynamic webRequest auth listener registers only when useLogins is ON and respects loginAllowSites', async () => {
  let addCalls = 0;
  let removeCalls = 0;
  let authCb = null;
  const overrides = {
    webRequest: {
      onBeforeSendHeaders: {
        addListener(fn) {
          addCalls++;
          authCb = fn;
        },
        removeListener(fn) {
          if (fn === authCb) {
            removeCalls++;
            authCb = null;
          }
        },
      },
    },
  };
  const { sandbox, listeners } = loadBg({ overrides });
  await new Promise((r) => setImmediate(r));
  assert.equal(addCalls, 0, 'listener stays unregistered when useLogins is false');

  // Enable useLogins + set an allowlist
  listeners['storage.onChanged']({ useLogins: { newValue: true }, loginAllowSites: { newValue: ['*.trusted.test'] } }, 'local');
  assert.equal(addCalls, 1, 'listener registers when useLogins turns on');
  assert.ok(typeof authCb === 'function');

  authCb({ url: 'https://dl.trusted.test/file.bin', requestHeaders: [{ name: 'Authorization', value: 'Bearer secret123' }] });
  authCb({ url: 'https://other.test/file.bin', requestHeaders: [{ name: 'Authorization', value: 'Bearer nope' }] });
  assert.equal(sandbox.authFor('https://dl.trusted.test/file.bin'), 'Bearer secret123');
  assert.equal(sandbox.authFor('https://other.test/file.bin'), undefined);

  // clearAuth wipes memory immediately
  const cleared = await sendMsg(listeners, { type: 'clearAuth' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.authCount, 0);
  assert.equal(sandbox.authFor('https://dl.trusted.test/file.bin'), undefined);

  // Turning useLogins off removes the listener
  listeners['storage.onChanged']({ useLogins: { newValue: false } }, 'local');
  assert.equal(removeCalls, 1, 'listener unregisters when useLogins turns off');
});

test('MIME fallback, per-site captureExts, snooze, per-tab pause, and incognito privacy', async () => {
  const { sandbox, local } = loadBg({ local: { token: 'tok', incognitoAsk: true, autoLaunch: false } });
  await new Promise((r) => setImmediate(r));

  const cfg = {
    captureEnabled: true,
    captureExts: ['zip', 'pdf'],
    captureMinSizeKB: 0,
    captureSkipSites: [],
    siteRules: [{ site: 'books.example.com', captureExts: ['epub'] }],
  };

  // Dynamic URL without extension matched via MIME_TO_EXT
  const pdfVerdict = sandbox.decide({ url: 'https://cdn.example.com/download?id=99', filename: '', mime: 'application/pdf', totalBytes: 50000 }, cfg);
  assert.equal(pdfVerdict.capture, true);

  // Per-site captureExts captures .epub on books.example.com only
  const epubAllowed = sandbox.decide({ url: 'https://books.example.com/novel.epub', filename: 'novel.epub', totalBytes: 50000 }, cfg);
  const epubBlocked = sandbox.decide({ url: 'https://other.example.com/novel.epub', filename: 'novel.epub', totalBytes: 50000 }, cfg);
  assert.equal(epubAllowed.capture, true);
  assert.equal(epubBlocked.capture, false);

  // Snooze + alarm expiry
  const alarmsCreated = [];
  let onAlarmCb = null;
  let lastAddBody = null;
  const { sandbox: bg2, listeners: l2 } = loadBg({
    local: { token: 'tok', autoLaunch: false, incognitoAsk: true },
    overrides: {
      alarms: {
        create(name, info) {
          alarmsCreated.push({ name, info });
        },
        clear() {
          return Promise.resolve(true);
        },
        onAlarm: {
          addListener(fn) {
            onAlarmCb = fn;
          },
        },
      },
      downloads: {
        cancel: () => Promise.resolve(),
        erase: () => Promise.resolve(),
      },
      cookies: { getAll: () => Promise.resolve([]) },
    },
    fetchImpl: async (url, opts) => {
      const p = new URL(url).pathname;
      if (p === '/ping') {
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ app: 'rea-dm', version: '0.4.0', protocol: 2, paired: true, capture: cfg }),
        };
      }
      if (p === '/add') {
        lastAddBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ ok: true, id: '11111111-1111-1111-1111-111111111111', filename: 'secret.zip' }),
        };
      }
      throw new Error(`unexpected ${p}`);
    },
  });
  await new Promise((r) => setImmediate(r));

  // Snooze prevents capture
  const sn = await sendMsg(l2, { type: 'setSnooze', minutes: 15 });
  assert.equal(sn.ok, true);
  assert.ok(sn.snoozeUntil > Date.now());
  assert.ok(alarmsCreated.some((a) => a.name === 'rea-dm-snooze-end'));
  const whileSnoozed = await bg2.interceptDownload({ id: 1, url: 'https://example.com/a.zip', filename: 'a.zip', totalBytes: 2048 });
  assert.equal(whileSnoozed, false);

  // Alarm clears snooze
  await onAlarmCb({ name: 'rea-dm-snooze-end' });

  // Incognito download forces ask:true and strips referer & pageUrl
  const incCaptured = await bg2.interceptDownload({
    id: 2,
    url: 'https://example.com/secret.zip',
    referrer: 'https://private.site/page',
    filename: 'secret.zip',
    totalBytes: 2048,
    incognito: true,
  });
  assert.equal(incCaptured, true);
  assert.equal(lastAddBody.ask, true);
  assert.equal(lastAddBody.referer, '');
  assert.equal(lastAddBody.pageUrl, '');

  // Second call for same download id (e.g. from onDeterminingFilename) is deduped
  lastAddBody = null;
  const dupCall = await bg2.interceptDownload({ id: 2, url: 'https://example.com/secret.zip', filename: 'secret.zip', totalBytes: 2048 }, { fromDetermining: true });
  assert.equal(dupCall, false);
  assert.equal(lastAddBody, null);

  // Per-tab pause blocks only that tab
  await sendMsg(l2, { type: 'toggleTabPause', tabId: 42 });
  await sendMsg(l2, { type: 'linkClick', url: 'https://example.com/tab.zip', alt: false, shift: false }, { tab: { id: 42 } });
  const pausedCapture = await bg2.interceptDownload({ id: 3, url: 'https://example.com/tab.zip', filename: 'tab.zip', totalBytes: 2048 });
  assert.equal(pausedCapture, false);
  assert.ok(local.token === 'tok');
});

test('HLS/DASH manifest parsing, subtitle sniffing, playlist detection, and per-tab storage isolation', async () => {
  const { sandbox, listeners, session } = loadBg();
  await new Promise((r) => setImmediate(r));

  const hlsText = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080',
    'high/index.m3u8',
  ].join('\n');
  const hlsVars = sandbox.parseHlsMaster(hlsText, 'https://cdn.example/video/master.m3u8');
  assert.equal(hlsVars.length, 2);
  assert.equal(hlsVars[0].height, 1080);
  assert.equal(hlsVars[0].url, 'https://cdn.example/video/high/index.m3u8');
  assert.match(hlsVars[0].label, /1080p/);

  const dashText = `
    <MPD>
      <Representation id="1" mimeType="video/mp4" width="1280" height="720" bandwidth="2500000"/>
      <Representation id="2" mimeType="video/mp4" width="1920" height="1080" bandwidth="6000000"/>
      <Representation id="3" mimeType="audio/mp4" bandwidth="128000"/>
    </MPD>
  `;
  const dashVars = sandbox.parseDashManifest(dashText);
  assert.equal(dashVars.length, 3);
  assert.equal(dashVars[0].height, 1080);
  assert.equal(dashVars[2].quality, 'audio');

  // Subtitle sniffing
  const sub = sandbox.classify({ url: 'https://cdn.example/captions_en.vtt', responseHeaders: [{ name: 'Content-Type', value: 'text/vtt' }] });
  assert.equal(sub.kind, 'subtitle');
  const srt = sandbox.classify({ url: 'https://cdn.example/movie.srt', responseHeaders: [] });
  assert.equal(srt.kind, 'subtitle');

  // Playlist detection
  assert.equal(sandbox.isPlaylistUrl('https://www.youtube.com/playlist?list=PL123'), true);
  assert.equal(sandbox.isPlaylistUrl('https://www.youtube.com/watch?v=abc&list=PL123'), false);
  assert.equal(sandbox.isPlaylistUrl('https://soundcloud.com/artist/sets/album'), true);

  // Per-tab storage isolation + clearTabMedia
  listeners['webRequest.onHeadersReceived']({ tabId: 10, statusCode: 200, url: 'https://cdn.example/a.vtt', responseHeaders: [] });
  listeners['webRequest.onHeadersReceived']({ tabId: 11, statusCode: 200, url: 'https://cdn.example/b.vtt', responseHeaders: [] });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(session['found:10'].length, 1);
  assert.equal(session['found:11'].length, 1);

  await sendMsg(listeners, { type: 'clearTabMedia', tabId: 10 });
  assert.equal(session['found:10'], undefined);
  assert.equal(session['found:11'].length, 1);
});

test('desktop bridge supports appAction, control remove, extended siteRule, direct links, and checksum summary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-ext-imp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const m = new Manager({ dataDir: dir, downloadDir: dir });
  t.after(() => clearTimeout(m._saveTimer));
  let focused = 0;
  const emitted = [];
  const handlers = createCaptureHandlers({
    manager: m,
    ui: { version: '0.4.0', showWindow: () => focused++, emit: (n, p) => emitted.push([n, p]), openFile: async () => {}, showInFolder: async () => {} },
  });

  // Sanitizers
  assert.deepEqual(sanitizeAppAction({ action: 'focus' }), { action: 'focus' });
  assert.deepEqual(sanitizeAppAction({ action: 'throttle', limitKB: 512, durationMin: 30 }), { action: 'throttle', limitKB: 512, durationMin: 30 });
  assert.throws(() => sanitizeAppAction({ action: 'quit' }), /Unknown action/);
  assert.deepEqual(sanitizeControl({ id: '0f8fad5b-d9cb', action: 'remove' }), { id: '0f8fad5b-d9cb', action: 'remove' });
  assert.deepEqual(sanitizeSiteRule({ host: 'cdn.test', queueId: 'main', quality: '1080', maxConnections: 4, maxConcurrent: 2, captureExts: ['EPUB', 'pdf'] }), {
    host: 'cdn.test',
    queueId: 'main',
    quality: '1080',
    remove: false,
    maxConnections: 4,
    maxConcurrent: 2,
    captureExts: ['epub', 'pdf'],
  });
  const sl = sanitizeLinks({ links: [{ url: 'https://a.test/1.zip', text: '1' }], queueId: 'main', direct: true, startNow: false });
  assert.equal(sl.direct, true);
  assert.equal(sl.queueId, 'main');

  // Handlers: appAction focus & throttle
  await handlers.appAction({ action: 'focus' });
  assert.equal(focused, 1);
  const th = await handlers.appAction({ action: 'throttle', limitKB: 512, durationMin: 30 });
  assert.equal(th.throttle.effectiveLimitKB, 512);
  assert.equal(th.throttle.tempThrottle.limitKB, 512);
  const list = await handlers.downloads();
  assert.equal(list.throttle.effectiveLimitKB, 512);
  await handlers.appAction({ action: 'throttle', limitKB: 0, durationMin: 0 });

  // Handlers: siteRule persists extended fields
  const sr = await handlers.siteRule({ host: 'cdn.test', queueId: 'main', quality: '720', maxConnections: 6, maxConcurrent: 2, captureExts: ['epub'] });
  const saved = sr.siteRules.find((r) => r.site === 'cdn.test');
  assert.equal(saved.maxConnections, 6);
  assert.equal(saved.maxConcurrent, 2);
  assert.deepEqual(saved.captureExts, ['epub']);

  // Handlers: direct links add straight to queue without emitting review dialog
  const added = await handlers.links({
    links: [
      { url: 'https://cdn.test/one.zip', text: 'One' },
      { url: 'https://cdn.test/two.zip', text: 'Two' },
    ],
    queueId: 'main',
    direct: true,
    startNow: false,
  });
  assert.equal(added.direct, true);
  assert.equal(added.count, 2);
  assert.equal(emitted.length, 0);

  // Handlers: control remove
  const firstId = [...m.items.keys()][0];
  await handlers.control({ id: firstId, action: 'remove' });
  assert.equal(m.items.has(firstId), false);

  // Summary includes checksum status
  const s = summary({ id: '1', kind: 'http', filename: 'a.zip', status: 'completed', size: 10, downloaded: 10, speed: 0, url: 'https://a.test/a.zip', addedAt: 1, checksum: { status: 'match', algorithm: 'sha256' } });
  assert.deepEqual(s.checksum, { status: 'match', algorithm: 'sha256' });
});

test('onDeterminingFilename waits for in-flight onCreated and captures Content-Disposition filenames; older app builds degrade gracefully', async () => {
  const cfg = { captureEnabled: true, captureExts: ['zip'], captureMinSizeKB: 0, captureSkipSites: [], siteRules: [] };
  let addCount = 0;
  let lastAdded = null;
  let eventsHits = 0;
  let pingCalls = 0;
  let pingCapabilities = null;

  const { sandbox, listeners } = loadBg({
    local: { token: 'tok', autoLaunch: false },
    overrides: {
      downloads: {
        cancel: () => Promise.resolve(),
        erase: () => Promise.resolve(),
      },
      cookies: { getAll: () => Promise.resolve([]) },
    },
    fetchImpl: async (url, opts) => {
      const p = new URL(url).pathname;
      if (p === '/ping') {
        pingCalls++;
        // Delay first capture ping slightly so onDeterminingFilename overlaps with onCreated.
        if (pingCalls === 2) await new Promise((r) => setTimeout(r, 25));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            app: 'rea-dm',
            version: '0.4.0',
            protocol: 2,
            paired: true,
            ...(pingCapabilities ? { capabilities: pingCapabilities } : {}),
            capture: cfg,
          }),
        };
      }
      if (p === '/events') {
        eventsHits++;
        return { ok: false, status: 404, json: async () => ({ error: 'not found', code: 'not_found' }) };
      }
      if (p === '/app' || p === '/profiles') {
        return { ok: false, status: 404, json: async () => ({ error: 'not found', code: 'not_found' }) };
      }
      if (p === '/control') {
        return { ok: false, status: 400, json: async () => ({ error: 'Unknown action', code: 'bad_request' }) };
      }
      if (p === '/add') {
        addCount++;
        lastAdded = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ ok: true, id: '11111111-1111-1111-1111-111111111111', filename: lastAdded.filename || 'file.zip' }) };
      }
      throw new Error(`unexpected ${p}`);
    },
  });
  sandbox.TextDecoder = TextDecoder;
  sandbox.AbortController = AbortController;
  await new Promise((r) => setImmediate(r));

  // Force next ping inside interceptDownload to hit the delayed branch.
  const stLegacy = await sendMsg(listeners, { type: 'status' });
  assert.equal(stLegacy.ok, true);
  assert.equal(stLegacy.legacyApp, true);

  // Race: onCreated sees dynamic URL without filename; onDeterminingFilename arrives while onCreated is in flight.
  const pCreated = sandbox.interceptDownload({ id: 99, url: 'https://cdn.test/download?id=5', filename: '', mime: '', totalBytes: 50000 }, { fromDetermining: false });
  const pDetermining = sandbox.interceptDownload({ id: 99, url: 'https://cdn.test/download?id=5', filename: 'bundle.zip', mime: '', totalBytes: 50000 }, { fromDetermining: true });
  const [r1, r2] = await Promise.all([pCreated, pDetermining]);
  assert.equal(r1, false);
  assert.equal(r2, true);
  assert.equal(addCount, 1);
  assert.equal(lastAdded.filename, 'bundle.zip');

  // SSE 404 is cached so /events is not hammered repeatedly.
  assert.equal(await sandbox.startSse(), false);
  assert.equal(await sandbox.startSse(), false);
  assert.equal(eventsHits, 1);

  // Older app route errors produce actionable guidance instead of raw "not found" / "Unknown action".
  const appRes = await sendMsg(listeners, { type: 'appAction', action: 'pauseAll' });
  assert.equal(appRes.ok, false);
  assert.match(appRes.error, /older build|restart/i);

  const profRes = await sendMsg(listeners, { type: 'exportProfiles' });
  assert.equal(profRes.ok, false);
  assert.match(profRes.error, /Update or restart/i);

  const remRes = await sendMsg(listeners, { type: 'control', id: '11111111-1111-1111-1111-111111111111', action: 'remove' });
  assert.equal(remRes.ok, false);
  assert.match(remRes.error, /older build|restart/i);

  // Once the desktop app reports capabilities, legacyApp clears.
  pingCapabilities = ['sse', 'appAction', 'profiles', 'controlRemove'];
  const stModern = await sendMsg(listeners, { type: 'status' });
  assert.equal(stModern.ok, true);
  assert.equal(stModern.legacyApp, false);
});
