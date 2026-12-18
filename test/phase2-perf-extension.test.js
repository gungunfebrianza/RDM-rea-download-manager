'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { Manager } = require('../src/core/manager');
const { createCaptureHandlers } = require('../src/main/capture-handlers');
const { Pairing } = require('../src/main/pairing');
const { buildManifest, HOST_NAME } = require('../src/main/native-host');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-p2-'));

test('capture-handlers preserves saveDir on /site-rule edits and caches recent snapshot across progress ticks', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  m.updateSettings({
    siteRules: [{ site: 'releases.example', queueId: 'main', quality: '', saveDir: 'D:/Custom' }],
  });
  const handlers = createCaptureHandlers({
    manager: m,
    ui: { showWindow: () => {}, emit: () => {}, openFile: () => {}, showInFolder: () => {}, version: '0.4.0' },
  });

  await handlers.siteRule({ host: 'releases.example', queueId: 'main', quality: '1080', maxConnections: 4, remove: false });
  const rule = m.settings.siteRules.find((r) => r.site === 'releases.example');
  assert.equal(rule.saveDir, 'D:/Custom', 'desktop-configured saveDir preserved after popup siteRule save');
  assert.equal(rule.maxConnections, 4);

  m.add({ url: 'https://example.com/a.zip' });
  m.add({ url: 'https://example.com/b.zip' });
  const snap1 = await handlers.downloads({ since: 0, wait: 0 });
  const snap2 = await handlers.downloads({ since: 0, wait: 0 });
  assert.strictEqual(snap1, snap2, 'unchanged rev reuses cached downloads snapshot');
  assert.equal(snap1.items.length, 2);
});

test('Pairing uses async store save for touch() and caches decoded token hashes', () => {
  let list = [];
  let syncSaves = 0;
  let asyncSaves = 0;
  let now = 100000;
  const p = new Pairing({
    now: () => now,
    store: {
      load: () => list,
      save: (next) => {
        syncSaves++;
        list = next;
      },
      saveAsync: (next) => {
        asyncSaves++;
        list = next;
      },
    },
  });
  let code = '';
  p.onEvent = (ev) => {
    if (ev.type === 'request') code = ev.request.code;
  };
  const { requestId } = p.request('Chrome');
  const token = p.confirm(requestId, code, '0.4.0');
  assert.equal(syncSaves, 1);

  const browser = p.check(token);
  assert.ok(browser);
  now += 70000;
  p.touch(browser, '0.4.0');
  assert.equal(syncSaves, 1, 'touch() did not trigger synchronous fsync save');
  assert.equal(asyncSaves, 1, 'touch() persisted asynchronously');
});

test('Native Messaging manifest builds valid Chromium and Firefox entries', () => {
  const chrome = buildManifest({
    hostPath: 'C:\\Rea\\rea-dm-host.cmd',
    extensionIds: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'invalid-id'],
    browser: 'chromium',
  });
  assert.equal(chrome.name, HOST_NAME);
  assert.deepEqual(chrome.allowed_origins, ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/']);

  const fx = buildManifest({ hostPath: '/usr/local/bin/rea-dm-host.sh', browser: 'firefox' });
  assert.deepEqual(fx.allowed_extensions, ['rea-dm@rea-download-manager.dev']);
});

test('extension HLS/DASH manifest parsers handle AdaptationSet audio, EXT-X-MEDIA audio, codecs/fps, and DRM detection', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  const extract = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `missing ${name}`);
    let depth = 0;
    let i = src.indexOf('{', start);
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`unclosed ${name}`);
  };
  const ctx = { URL };
  vm.runInNewContext(
    `${extract('fmtBitrate')}\n${extract('parseHlsMaster')}\n${extract('parseDashManifest')}\n${extract('manifestHasDrm')}`,
    ctx
  );

  const hls = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example/key"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio_en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="av01.0.08M.08,mp4a.40.2"',
    '1080p.m3u8',
  ].join('\n');
  const hlsVars = ctx.parseHlsMaster(hls, 'https://cdn.example/master.m3u8');
  assert.equal(hlsVars.length, 2);
  assert.match(hlsVars[0].label, /1080p 60fps.*AV1/);
  assert.equal(hlsVars[1].quality, 'audio');
  assert.equal(ctx.manifestHasDrm(hls, 'hls'), true);

  const dash = `
    <MPD>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" width="1280" height="720" bandwidth="2500000" />
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4">
        <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
        <Representation id="a1" bandwidth="128000" />
      </AdaptationSet>
    </MPD>
  `;
  const dashVars = ctx.parseDashManifest(dash);
  assert.equal(dashVars.length, 2, 'DASH audio variant inherited from AdaptationSet mimeType');
  assert.equal(dashVars[0].quality, '720');
  assert.equal(dashVars[1].quality, 'audio');
  assert.equal(ctx.manifestHasDrm(dash, 'dash'), true);
});
