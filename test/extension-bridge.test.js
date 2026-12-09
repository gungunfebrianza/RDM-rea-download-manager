'use strict';

// The app <-> browser extension bridge: pairing, protocol versions, the new
// routes (downloads, control, refresh, site rules), duplicate hand-offs, and
// the extension's own capture decisions.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { Pairing, MAX_ATTEMPTS } = require('../src/main/pairing');
const { startCaptureServer, sanitizeAddItem, sanitizeLinks, sanitizeControl, sanitizeSiteRule, extensionInfo, PROTOCOL, MAX_LINKS } = require('../src/main/capture-server');
const { createCaptureHandlers, siteRuleFor } = require('../src/main/capture-handlers');
const { Manager } = require('../src/core/manager');
const { request } = require('../src/core/http');
const { listen, listening } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-bridge-'));
const EXT = { Origin: 'chrome-extension://abcdefghijklmnop', 'X-Rea-Extension': `0.3.0; protocol=${PROTOCOL}` };

function memoryPairing(now = Date.now) {
  let saved = [];
  const codes = [];
  const p = new Pairing({ store: { load: () => saved, save: (l) => (saved = l) }, onCode: (c) => codes.push(c), now });
  return { p, codes, saved: () => saved };
}

test('pairing: the code shown in the app gives a token; only its hash is stored', () => {
  const { p, codes, saved } = memoryPairing();
  const { requestId } = p.request('Chrome on Linux');
  assert.strictEqual(codes.length, 1);
  assert.match(codes[0].code, /^\d{6}$/);
  assert.throws(() => p.confirm(requestId, codes[0].code === '000000' ? '111111' : '000000'), /Wrong code/);
  const token = p.confirm(requestId, `${codes[0].code.slice(0, 3)} ${codes[0].code.slice(3)}`, '0.3.0');
  assert.ok(token.length >= 40);
  assert.ok(!JSON.stringify(saved()).includes(token), 'the token itself is never saved');
  assert.strictEqual(p.check(token).name, 'Chrome on Linux');
  assert.strictEqual(p.check('nope'), null);
  assert.strictEqual(p.check(''), null);
  assert.throws(() => p.confirm(requestId, codes[0].code), /expired/, 'a request pairs once');
  p.revoke(p.list()[0].id);
  assert.strictEqual(p.check(token), null);
});

test('pairing: wrong guesses and old codes are refused', () => {
  let now = 1_000_000;
  const { p, codes } = memoryPairing(() => now);
  const { requestId } = p.request('x');
  const wrong = codes[0].code === '123456' ? '654321' : '123456';
  for (let i = 1; i < MAX_ATTEMPTS; i++) assert.throws(() => p.confirm(requestId, wrong), /Wrong code/);
  assert.throws(() => p.confirm(requestId, wrong), /Too many/);
  assert.throws(() => p.confirm(requestId, codes[0].code), /expired/, 'the request is gone after too many guesses');

  const second = p.request('y');
  now += 3 * 60 * 1000;
  assert.throws(() => p.confirm(second.requestId, codes[1].code), /expired/);
});

test('capture server: unpaired extensions see only the version and cannot add', async (t) => {
  const { p, codes } = memoryPairing();
  const added = [];
  const server = startCaptureServer(
    0,
    {
      ping: ({ paired }) => (paired ? { app: 'rea-dm', version: '1', capture: { captureEnabled: true } } : { app: 'rea-dm', version: '1' }),
      add: async (item) => (added.push(item), { ok: true }),
      links: async () => ({ ok: true }),
    },
    () => {}, // listening() reports it
    { pairing: p }
  );
  const port = await listening(server);
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${port}`;
  const req = (method, route, body, headers = {}) =>
    fetch(`${base}${route}`, { method, headers: { ...EXT, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });

  let ping = await (await req('GET', '/ping')).json();
  assert.strictEqual(ping.paired, false);
  assert.strictEqual(ping.protocol, PROTOCOL);
  assert.strictEqual(ping.capture, undefined, 'settings stay private until paired');
  assert.strictEqual((await req('POST', '/add', { url: 'https://x/a.zip' })).status, 401);
  assert.strictEqual((await req('POST', '/add', { url: 'https://x/a.zip' }, { Origin: 'https://evil.example' })).status, 403);

  const { requestId } = await (await req('POST', '/pair/request', { name: 'Test' })).json();
  assert.strictEqual((await req('POST', '/pair/confirm', { requestId, code: 'abc' })).status, 403);
  const { token } = await (await req('POST', '/pair/confirm', { requestId, code: codes[0].code })).json();
  const auth = { Authorization: `Bearer ${token}` };

  ping = await (await req('GET', '/ping', null, auth)).json();
  assert.strictEqual(ping.paired, true);
  assert.deepStrictEqual(ping.capture, { captureEnabled: true });
  assert.strictEqual((await req('POST', '/add', { url: 'https://x/a.zip' }, auth)).status, 200);
  assert.strictEqual((await req('POST', '/add', { url: 'https://x/b.zip' }, { ...auth, 'X-Rea-Extension': '0.2.0' })).status, 426, 'an old extension is told to update');
  assert.deepStrictEqual(added.map((a) => a.url), ['https://x/a.zip']);
  assert.strictEqual(p.list()[0].extVersion, '0.2.0', 'the app shows the version it last heard from, even an outdated one');
});

test('capture server sanitizers: login header, flags, links cap, controls, site rules', () => {
  assert.strictEqual(sanitizeAddItem({ url: 'https://a/b', authorization: 'Bearer abc.def' }).authorization, 'Bearer abc.def');
  assert.strictEqual(sanitizeAddItem({ url: 'https://a/b', authorization: 'Bearer a\r\nX-Evil: 1' }).authorization, undefined);
  assert.strictEqual(sanitizeAddItem({ url: 'https://a/b', authorization: 'Digest x' }).authorization, undefined);
  assert.deepStrictEqual(sanitizeAddItem({ url: 'https://a/b', ask: true, force: 'yes', dir: '/etc' }), { url: 'https://a/b', ask: true });
  const many = Array.from({ length: MAX_LINKS + 50 }, (_, i) => ({ url: `https://a/${i}` }));
  assert.strictEqual(sanitizeLinks({ links: many }).links.length, MAX_LINKS);
  assert.deepStrictEqual(sanitizeControl({ id: '0f8fad5b-d9cb-469f-a165-70867728950e', action: 'pause' }), { id: '0f8fad5b-d9cb-469f-a165-70867728950e', action: 'pause' });
  assert.throws(() => sanitizeControl({ id: '../x', action: 'pause' }), /Valid id/);
  assert.throws(() => sanitizeControl({ id: '0f8fad5b-d9cb', action: 'delete' }), /Unknown action/);
  assert.deepStrictEqual(sanitizeSiteRule({ host: 'YouTube.com', queueId: 'main', quality: '9999' }), { host: 'youtube.com', queueId: 'main', quality: '', remove: false });
  assert.deepStrictEqual(extensionInfo('0.3.0; protocol=2'), { version: '0.3.0', protocol: 2 });
  assert.deepStrictEqual(extensionInfo(undefined), { version: '', protocol: 1 });
});

test('a login header from the browser is not sent on to another site after a redirect', async (t) => {
  const seen = [];
  const b = http.createServer((req, res) => (seen.push(req.headers.authorization), res.end('ok')));
  const bPort = await listen(b);
  const a = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(302, { Location: `http://127.0.0.1:${bPort}/file` }).end();
  });
  const aPort = await listen(a);
  t.after(() => (a.close(), b.close()));
  // localhost and 127.0.0.1 are different origins.
  const { res, req } = await request(`http://localhost:${aPort}/start`, { authorization: 'Bearer secret', lookup: (h, o, cb) => (o?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) });
  res.resume();
  req.destroy();
  assert.deepStrictEqual(seen, ['Bearer secret', undefined]);
});

function managerWithUi(t) {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => m.shutdown());
  m.updateSettings({ showAddDialog: false });
  const events = [];
  let now = Date.now();
  const ui = { version: '9.9.9', showWindow: () => events.push(['show']), emit: (n, p) => events.push([n, p]), openFile: async () => {}, showInFolder: async () => {} };
  const handlers = createCaptureHandlers({ manager: m, ui, now: () => now });
  return { m, events, handlers, advance: (ms) => (now += ms) };
}

test('hand-offs: duplicates are reported, "force" adds anyway, site rules pick the queue', async (t) => {
  const { m, events, handlers } = managerWithUi(t);
  m.updateSettings({ siteRules: [{ site: '*.example.com', queueId: 'main', quality: '720' }] });
  // Queued, not started: nothing touches the network.
  const first = await handlers.add({ url: 'http://127.0.0.1:9/a.zip', pageUrl: 'https://www.example.com/page' });
  assert.ok(first.id);
  const item = m.list().find((v) => v.id === first.id);
  assert.strictEqual(item.queueId, 'main');
  assert.strictEqual(item.sourcePage, 'https://www.example.com/page');
  m.stopQueue('main');

  const dup = await handlers.add({ url: 'http://127.0.0.1:9/a.zip' });
  assert.strictEqual(dup.ok, false);
  assert.strictEqual(dup.duplicate.id, first.id);
  assert.strictEqual(dup.duplicate.cookies, undefined, 'summaries never carry logins');

  const again = await handlers.add({ url: 'http://127.0.0.1:9/a.zip', force: true, ask: true });
  assert.strictEqual(again.dialog, true, '"ask" opens the file info dialog');
  assert.ok(events.some(([n, p]) => n === 'capture' && p.url === 'http://127.0.0.1:9/a.zip'));

  await handlers.media({ kind: 'page', pageUrl: 'https://video.example.com/watch' });
  const media = events.find(([n]) => n === 'media')[1];
  assert.strictEqual(media.quality, '720');
  assert.strictEqual(media.queueId, 'main');
  assert.strictEqual(siteRuleFor([{ site: '*', queueId: 'a' }, { site: 'x.com', queueId: 'b' }], 'https://x.com/').queueId, 'b', 'the more specific rule wins');

  await assert.rejects(handlers.siteRule({ host: 'a.com', queueId: 'nope', quality: '' }), /No such queue/);
  const set = await handlers.siteRule({ host: 'a.com', queueId: '', quality: 'audio' });
  assert.ok(set.siteRules.some((r) => r.site === 'a.com' && r.quality === 'audio'));
  const cleared = await handlers.siteRule({ host: 'a.com', remove: true });
  assert.ok(!cleared.siteRules.some((r) => r.site === 'a.com'));
});

test('downloads list, undo window and fresh links for expired addresses', async (t) => {
  const { m, handlers, advance } = managerWithUi(t);
  const v = m.add({ url: 'http://127.0.0.1:9/old.bin', referer: 'https://site.example/page', sourcePage: 'https://site.example/page' });
  const d = m.get(v.id);
  Object.assign(d.r, { status: 'error', error: 'Server answered 403 Forbidden' });

  const list = await handlers.downloads();
  const row = list.items.find((x) => x.id === v.id);
  assert.strictEqual(row.needsRefresh, true);
  assert.deepStrictEqual(Object.keys(list.stats).sort(), ['active', 'progress', 'speed']);

  const fresh = await handlers.refresh({ id: v.id, url: 'http://127.0.0.1:9/new.bin?sig=2', cookies: 'k=v' });
  assert.strictEqual(fresh.item.url, 'http://127.0.0.1:9/new.bin?sig=2');
  assert.strictEqual(m.findByUrl('http://127.0.0.1:9/old.bin').length, 0, 'the address index follows the new link');
  await new Promise((r) => setTimeout(r, 80));
  m.pause(v.id);

  const u = m.add({ url: 'http://127.0.0.1:9/undo.bin' });
  advance(3 * 60 * 1000);
  await assert.rejects(handlers.control({ id: u.id, action: 'undo' }), /Too late/);
  advance(-3 * 60 * 1000);
  const w = m.add({ url: 'http://127.0.0.1:9/undo2.bin', referer: 'https://r/' });
  const undone = await handlers.control({ id: w.id, action: 'undo' });
  assert.deepStrictEqual([undone.url, undone.referer], ['http://127.0.0.1:9/undo2.bin', 'https://r/']);
  assert.strictEqual(m.items.has(w.id), false);
  await assert.rejects(handlers.control({ id: v.id, action: 'open' }), /Not finished/);
  await assert.rejects(handlers.control({ id: '0f8fad5b-d9cb-469f-a165-70867728950e', action: 'pause' }), /No download/);
});

test('capture server answers a failing handler with 400 instead of leaving the request open', async (t) => {
  const server = startCaptureServer(0, { ping: () => ({}), add: async () => ({}), links: async () => ({}), control: async () => Promise.reject(new Error('Already finished')) }, () => {}); // listening() reports it
  const port = await listening(server);
  t.after(() => (server.closeAllConnections(), server.close()));
  const res = await fetch(`http://127.0.0.1:${port}/control`, {
    method: 'POST',
    headers: { ...EXT, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: '0f8fad5b-d9cb-469f-a165-70867728950e', action: 'undo' }),
    signal: AbortSignal.timeout(3000),
  });
  assert.strictEqual(res.status, 400);
  assert.strictEqual((await res.json()).error, 'Already finished');
});

test('extension: which browser downloads it takes, and why others stay', () => {
  const noop = () => {};
  const event = { addListener: noop };
  const chrome = {
    runtime: { id: 'self', getManifest: () => ({ version: '0.3.0' }), onMessage: event, onConnect: event, onInstalled: event, onStartup: event },
    storage: { local: { get: async (d) => d, set: async () => {}, remove: async () => {} }, session: { get: async () => ({}), set: async () => {} } },
    downloads: { onCreated: event },
    webRequest: { onBeforeSendHeaders: event, onBeforeRequest: event, onHeadersReceived: event },
    tabs: { onUpdated: event, onRemoved: event },
    contextMenus: { onClicked: event },
    commands: { onCommand: event },
    alarms: { create: noop, onAlarm: event },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {}, setIcon: async () => {} },
  };
  const ctx = vm.createContext({ chrome, navigator: { userAgent: 'test' }, fetch: async () => Promise.reject(new Error('offline')), AbortSignal, URL, setTimeout, clearTimeout, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8'), ctx);
  const cfg = { captureEnabled: true, captureExts: ['zip'], captureMinSizeKB: 100, captureSkipSites: ['*.skip.example'] };
  // Objects from the vm's realm: compare as plain JSON.
  const decide = (item) => JSON.parse(JSON.stringify(ctx.decide({ filename: '', totalBytes: 0, ...item }, cfg)));

  assert.deepStrictEqual(decide({ url: 'https://a.example/f.zip' }), { capture: true });
  assert.strictEqual(decide({ url: 'https://a.example/f.exe' }).capture, false);
  assert.match(decide({ url: 'blob:https://a.example/1', filename: '/home/x/f.zip' }).note, /page made this file/);
  assert.match(decide({ url: 'https://a.example/f.zip', totalBytes: 1000 }).note, /under 100 KB/);
  assert.strictEqual(decide({ url: 'https://cdn.skip.example/f.zip' }).capture, false);
  ctx.rememberPost({ method: 'POST', url: 'https://a.example/export.zip' });
  assert.match(decide({ url: 'https://a.example/export.zip' }).note, /form/);
  ctx.markPassThrough('https://a.example/again.zip');
  assert.strictEqual(decide({ url: 'https://a.example/again.zip' }).capture, false, 'a download given back to the browser is not taken again');
  assert.strictEqual(decide({ url: 'https://a.example/again.zip' }).capture, true, '...only once');

  ctx.rememberAuth({ url: 'https://api.example/x', requestHeaders: [{ name: 'Authorization', value: 'Bearer t' }] });
  assert.strictEqual(ctx.authFor('https://api.example/file.zip'), 'Bearer t');
  assert.strictEqual(ctx.authFor('https://other.example/file.zip'), undefined, 'only for the same host');
});
