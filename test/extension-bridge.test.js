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
const { Pairing, fileStore, MAX_ATTEMPTS } = require('../src/main/pairing');
const { MIN_EXTENSION_PROTOCOL, startCaptureServer, sanitizeAddItem, sanitizeLinks, sanitizeControl, sanitizeSiteRule, extensionInfo, PROTOCOL, MAX_LINKS } = require('../src/main/capture-server');
const { createCaptureHandlers, siteRuleFor } = require('../src/main/capture-handlers');
const { Manager } = require('../src/core/manager');
const { request } = require('../src/core/http');
const { listen, listening, fakeChrome } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-bridge-'));
const EXT = { Origin: 'chrome-extension://abcdefghijklmnop', 'X-Rea-Extension': `0.3.0; protocol=${PROTOCOL}` };

function memoryPairing(now = Date.now) {
  let saved = [];
  const codes = []; // what the app window was shown for each request
  const events = [];
  const timers = []; // expiry timers, run by hand
  const p = new Pairing({
    store: { load: () => saved, save: (l) => (saved = l) },
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'request') codes.push(e.request);
    },
    now,
    setTimer: (fn) => (timers.push(fn), { cancel() {} }),
  });
  return { p, codes, events, timers, saved: () => saved };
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
  assert.throws(() => p.confirm(requestId, codes[0].code), { code: 'pair_expired' }, 'a request pairs once');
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
  assert.throws(() => p.confirm(requestId, codes[0].code), { code: 'pair_too_many' }, 'the request is gone after too many guesses');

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

  d.r.finalUrl = 'http://127.0.0.1:9/old.bin?redirected=1'; // where the old link led
  const fresh = await handlers.refresh({ id: v.id, url: 'http://127.0.0.1:9/new.bin?sig=2', cookies: 'k=v' });
  assert.strictEqual(fresh.item.url, 'http://127.0.0.1:9/new.bin?sig=2');
  assert.strictEqual(d.r.finalUrl, '', 'the old redirect target is dropped, or the engine keeps asking the expired link');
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

test('duplicates: a signed link with a new token is the same file; a page that serves files by query is not', async (t) => {
  const { m, handlers } = managerWithUi(t);
  m.updateSettings({ siteRules: [{ site: 'cdn.example', queueId: 'main' }] }); // queued: no network
  const first = await handlers.add({ url: 'https://cdn.example/files/setup.zip?X-Amz-Signature=aaa', size: 5000, pageUrl: 'https://cdn.example/' });
  m.stopQueue('main');
  assert.ok(first.id);
  const signed = await handlers.add({ url: 'https://cdn.example/files/setup.zip?X-Amz-Signature=bbb', pageUrl: 'https://cdn.example/' });
  assert.strictEqual(signed.duplicate?.id, first.id);
  const otherSize = await handlers.add({ url: 'https://cdn.example/files/setup.zip?v=2', size: 9000, pageUrl: 'https://cdn.example/' });
  assert.ok(otherSize.id, 'a different size is a different file');

  const a = await handlers.add({ url: 'https://cdn.example/get.php?id=1', pageUrl: 'https://cdn.example/' });
  const b = await handlers.add({ url: 'https://cdn.example/get.php?id=2', pageUrl: 'https://cdn.example/' });
  assert.ok(a.id && b.id, 'download.php?id=… names a different file each time');
});

test('paired browsers live in their own file, never in the settings the window gets', (t) => {
  const dataDir = tmp();
  const old = [{ id: 'b1', name: 'Chrome', hash: 'a'.repeat(64), createdAt: 1, lastSeen: 1, extVersion: '0.3.0' }];
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ pairedBrowsers: old, serverPort: 47999 }));
  const m = new Manager({ dataDir, downloadDir: tmp() });
  m.load();
  t.after(() => m.shutdown());
  assert.strictEqual('pairedBrowsers' in m.settings, false);
  assert.strictEqual(m.settings.serverPort, 47999);

  const file = path.join(dataDir, 'browsers.json');
  const p = new Pairing({ store: fileStore(file, m.legacyPairedBrowsers) });
  assert.deepStrictEqual(p.list().map((b) => b.id), ['b1'], 'an older list is carried over');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), old);
  p.revoke('b1');
  // A fresh start reads the file, not the old settings copy.
  assert.deepStrictEqual(new Pairing({ store: fileStore(file, old) }).list(), []);
  m.flush();
  assert.strictEqual('pairedBrowsers' in JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')), false);
});

test('undo right after a small file finished still removes it, file included', async (t) => {
  const { m, handlers, advance } = managerWithUi(t);
  const payload = Buffer.alloc(4096, 7);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': payload.length, 'Content-Type': 'application/octet-stream' });
    res.end(payload);
  });
  const port = await listen(server);
  t.after(() => server.close());
  const dir = tmp();
  const v = m.add({ url: `http://127.0.0.1:${port}/small.bin`, dir, filename: 'small.bin', connections: 1, referer: 'https://r/', start: 'now' });
  const d = m.get(v.id);
  if (d.r.status !== 'completed') await new Promise((resolve) => d.once('done', resolve));
  assert.strictEqual(d.r.status, 'completed', d.r.error);
  assert.ok(fs.existsSync(d.finalPath()));

  advance(30 * 1000); // the user reads the notice, then presses Undo
  const undone = await handlers.control({ id: v.id, action: 'undo' });
  assert.strictEqual(undone.url, `http://127.0.0.1:${port}/small.bin`);
  assert.strictEqual(m.items.has(v.id), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'small.bin')), false, 'the finished copy goes too');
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
  const { chrome } = fakeChrome({ version: '0.3.0', id: 'self' });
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
});

/** Run extension/background.js in a vm; `session` may be shared to imitate a worker restart. */
// The worker in a sandbox. With `app` (a port), it talks to a real capture
// server there, as the extension would; otherwise every request answers ok.
function loadBackground(session = {}, { app = 0, local = {} } = {}) {
  const fake = fakeChrome({ id: 'self', version: '0.3.0', session, local: { ...local, ...(app ? { port: app } : {}) }, overrides: { tabs: { query: async () => [], get: async () => null } } });
  const requests = [];
  const fetch = async (url, init = {}) => {
    requests.push({ path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (app) return globalThis.fetch(url, { ...init, headers: { ...init.headers, Origin: 'chrome-extension://self' } });
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };
  // The worker polls on timers of its own; they must not keep the test process alive.
  const timer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  };
  const ctx = vm.createContext({ chrome: fake.chrome, navigator: { userAgent: 'test' }, fetch, AbortSignal, URL, setTimeout: timer, clearTimeout, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8'), ctx);
  const send = (msg) => new Promise((resolve) => fake.listeners['runtime.onMessage'](msg, { id: 'self' }, resolve));
  return { ctx, fake, requests, send };
}

test('extension: a notice button still works after Chrome restarts the worker', async () => {
  const first = loadBackground();
  await first.ctx.notice(-1, { text: 'Sent to Rea DM', actions: [{ label: 'Show', op: ['control', { id: 'abc', action: 'show' }] }] });
  const [id] = Object.keys(first.fake.session.toasts);
  assert.ok(id, 'the button is saved in session storage');

  // A new worker: nothing in memory, the same session storage.
  const second = loadBackground(first.fake.session);
  const r = await second.send({ type: 'toastAction', id, key: '0' });
  assert.strictEqual(r.ok, true, r.error);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(second.requests.find((q) => q.path === '/control').body)), { id: 'abc', action: 'show' });
  const again = await second.send({ type: 'toastAction', id, key: '0' });
  assert.match(again.error, /Too late/, 'a button works once');
});

test('extension: the fresh-link wait survives a worker restart', async () => {
  const first = loadBackground();
  first.fake.chrome.tabs.create = async () => ({ id: 42 });
  await first.send({ type: 'refreshLink', id: 'abc', page: 'https://site.example/p', filename: 'f.zip' });
  assert.strictEqual(first.fake.session.refreshWatch.tabId, 42);
  const second = loadBackground(first.fake.session);
  second.fake.listeners['tabs.onRemoved'](42);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(second.fake.session.refreshWatch, undefined, 'closing its tab ends the wait');
});

test('app and extension agree on the bridge protocol', () => {
  const bg = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  const num = (name) => Number(new RegExp(`const ${name} = (\\d+)`).exec(bg)?.[1]);
  assert.strictEqual(num('EXT_PROTOCOL'), PROTOCOL, 'they ship together, so they speak the same version');
  assert.ok(num('EXT_PROTOCOL') >= MIN_EXTENSION_PROTOCOL, 'the app accepts this extension');
  assert.ok(PROTOCOL >= num('MIN_APP_PROTOCOL'), 'the extension accepts this app');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  const pkg = require('../package.json');
  assert.strictEqual(manifest.version, pkg.version, 'app and extension carry the same version number');
});

test('every page that uses the hidden attribute makes it win over display rules', () => {
  // `.fix { display: grid }` once beat `hidden` and left an empty panel showing.
  for (const file of ['src/renderer/styles.css', 'extension/popup.html']) {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(text, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/, file);
  }
});

test('extension: site login headers are read only after the person turns it on', async () => {
  const { ctx, fake } = loadBackground();
  await new Promise((r) => setTimeout(r, 5));
  const seen = { url: 'https://api.example/files/a.zip', requestHeaders: [{ name: 'Authorization', value: 'Bearer abc' }] };
  ctx.rememberAuth(seen);
  assert.strictEqual(ctx.authFor('https://api.example/x.zip'), undefined, 'off by default');

  fake.listeners['storage.onChanged']({ useLogins: { newValue: true } }, 'local');
  ctx.rememberAuth(seen);
  assert.strictEqual(ctx.authFor('https://api.example/x.zip'), 'Bearer abc');
  assert.strictEqual(ctx.authFor('https://other.example/x.zip'), undefined, 'only for the same site');

  fake.listeners['storage.onChanged']({ useLogins: { newValue: false } }, 'local');
  assert.strictEqual(ctx.authFor('https://api.example/x.zip'), undefined, 'turning it off forgets what was kept');
});

test('downloads long poll: answers on a change, on timeout or when the browser leaves; listens only while held', async (t) => {
  const { m, handlers } = managerWithUi(t);
  const first = await handlers.downloads();
  assert.ok(Number.isInteger(first.rev));
  const base = m.listenerCount('item');

  let answered = false;
  const held = handlers.downloads({ since: first.rev, wait: 5000 }).then((r) => ((answered = true), r));
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(answered, false, 'nothing changed: still waiting');
  assert.strictEqual(m.listenerCount('item'), base + 1);
  const v = m.add({ url: 'http://127.0.0.1:9/lp.bin', start: 'later', queueId: 'main' });
  m.stopQueue('main');
  const next = await held;
  assert.ok(next.rev > first.rev);
  assert.ok(next.items.some((x) => x.id === v.id));
  assert.strictEqual(m.listenerCount('item'), base, 'stops listening once nobody waits');

  const t0 = Date.now();
  await handlers.downloads({ since: next.rev, wait: 60 });
  assert.ok(Date.now() - t0 >= 50, 'times out');
  const gone = new AbortController();
  const left = handlers.downloads({ since: next.rev, wait: 5000, signal: gone.signal });
  gone.abort();
  await left;
  assert.strictEqual(m.listenerCount('item'), base);
  assert.ok((await handlers.downloads({ since: 1, wait: 5000 })).rev > 1, 'an old rev answers at once');
});

test('capture server passes the long-poll query and lets go when the browser closes the request', async (t) => {
  const seen = [];
  const server = startCaptureServer(0, { ping: () => ({}), downloads: async (q) => (seen.push(q), await new Promise((r) => (q.wait ? q.signal.addEventListener('abort', r) : r())), { rev: 3, items: [] }) }, () => {}); // listening() reports it
  const port = await listening(server);
  t.after(() => (server.closeAllConnections(), server.close()));
  const res = await fetch(`http://127.0.0.1:${port}/downloads`, { headers: EXT });
  assert.strictEqual((await res.json()).rev, 3);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/downloads?since=3&wait=20000`, { headers: EXT, signal: AbortSignal.timeout(150) }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(seen.map((q) => [q.since, q.wait]), [[undefined, 0], [3, 20000]]);
  assert.strictEqual(seen[1].signal.aborted, true, 'the held request is let go');
});

// ---------- pairing as one state machine (app, server, worker) ----------

test('pairing: every refusal carries a code, wrong codes say how many tries are left', () => {
  const { p, codes, events } = memoryPairing();
  const { requestId, check, triesLeft } = p.request('Chrome on Linux');
  assert.match(check, /^[A-Z]{4}$/, 'a check word to compare in the app');
  assert.strictEqual(triesLeft, MAX_ATTEMPTS);
  const wrong = codes[0].code === '000000' ? '111111' : '000000';
  assert.throws(() => p.confirm(requestId, wrong), (e) => e.code === 'pair_wrong_code' && e.extra.triesLeft === MAX_ATTEMPTS - 1 && /4 tries left/.test(e.message));
  assert.deepStrictEqual(events.at(-1).type, 'update', 'the app window hears about the wrong code');
  assert.strictEqual(events.at(-1).request.triesLeft, MAX_ATTEMPTS - 1);
  assert.deepStrictEqual(p.status(requestId), { state: 'waiting', expiresAt: codes[0].expiresAt, triesLeft: MAX_ATTEMPTS - 1 });
  for (let i = 2; i < MAX_ATTEMPTS; i++) assert.throws(() => p.confirm(requestId, wrong), { code: 'pair_wrong_code' });
  assert.throws(() => p.confirm(requestId, wrong), { code: 'pair_too_many' });
  assert.deepStrictEqual(events.at(-1), { type: 'end', requestId, name: 'Chrome on Linux', reason: 'too_many' });
  assert.throws(() => p.status(requestId), { code: 'pair_too_many' }, 'the browser learns why, not just "expired"');
  assert.deepStrictEqual(p.requests(), []);
  assert.strictEqual(p.last.reason, 'too_many');
});

test('pairing: Allow in the app pairs without typing; Deny and Cancel end it with a reason', () => {
  const { p, events, saved } = memoryPairing();
  const a = p.request('A');
  assert.strictEqual(p.status(a.requestId).state, 'waiting');
  assert.strictEqual(p.approve(a.requestId), true);
  assert.strictEqual(events.at(-1).request.approved, true);
  const r = p.status(a.requestId, '0.4.0');
  assert.strictEqual(r.state, 'paired');
  assert.strictEqual(p.check(r.token).name, 'A');
  assert.strictEqual(saved()[0].extVersion, '0.4.0');
  assert.strictEqual(events.at(-1).reason, 'paired');
  assert.throws(() => p.status(a.requestId), { code: 'pair_expired' }, 'a token is handed out once');

  const b = p.request('B');
  p.deny(b.requestId);
  assert.throws(() => p.status(b.requestId), { code: 'pair_denied' });
  assert.strictEqual(p.approve(b.requestId), false, 'too late to allow');

  const c = p.request('C');
  p.cancel(c.requestId);
  assert.throws(() => p.confirm(c.requestId, '123456'), { code: 'pair_cancelled' });
  assert.deepStrictEqual(events.filter((e) => e.type === 'end').map((e) => e.reason), ['paired', 'denied', 'cancelled']);
});

test('pairing: the app window learns of an expiry on its own, and of a request replaced by newer ones', () => {
  let now = 1_000_000;
  const { p, events, timers } = memoryPairing(() => now);
  const first = p.request('old');
  p.request('2');
  p.request('3');
  p.request('4'); // over MAX_PENDING: the oldest goes
  assert.deepStrictEqual(events.find((e) => e.type === 'end'), { type: 'end', requestId: first.requestId, name: 'old', reason: 'replaced' });
  assert.throws(() => p.status(first.requestId), { code: 'pair_expired' });
  now += 3 * 60 * 1000;
  timers.at(-1)(); // nobody asked: the timer alone ends it
  assert.deepStrictEqual(events.filter((e) => e.reason === 'expired').length, 3);
  assert.deepStrictEqual(p.requests(), []);
});

test('error codes: the app and the extension use the same list', () => {
  const { ERR } = require('../src/main/errors');
  const bg = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
  const block = /const ERR = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(bg)?.[1];
  assert.ok(block, 'background.js defines ERR');
  const ext = Object.fromEntries([...block.matchAll(/(\w+): '([\w]+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepStrictEqual(ext, { ...ERR });
  // and the popup never decides by wording any more
  const popup = fs.readFileSync(path.join(__dirname, '..', 'extension', 'popup.js'), 'utf8');
  assert.doesNotMatch(popup, /\.test\(r\.error\)/);
});

/** A capture server with a real Pairing on a free port. */
async function pairingServer(t, bundledExtension = '') {
  const pairing = memoryPairing();
  const server = startCaptureServer(0, { ping: ({ paired }) => ({ app: 'rea-dm', version: '9.9.9', bundledExtension, ...(paired ? { stats: { active: 0, speed: 0, progress: null } } : {}) }), downloads: async () => ({ rev: 1, stats: { active: 0, speed: 0, progress: null }, items: [] }) }, () => {}, { pairing: pairing.p });
  const port = await listening(server);
  t.after(() => (server.closeAllConnections(), server.close()));
  return { ...pairing, port };
}

test('capture server: refusals name their code', async (t) => {
  const { port, codes } = await pairingServer(t);
  const req = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', headers: { ...EXT, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let r = await req('/add', { url: 'https://x/a.zip' });
  assert.deepStrictEqual([r.status, (await r.json()).code], [401, 'not_paired']);
  const { requestId, check } = await (await req('/pair/request', { name: 'T' })).json();
  assert.strictEqual(check, codes[0].check);
  r = await req('/pair/confirm', { requestId, code: '1' });
  const body = await r.json();
  assert.deepStrictEqual([r.status, body.code, body.triesLeft], [403, 'pair_wrong_code', MAX_ATTEMPTS - 1]);
  assert.deepStrictEqual(await (await req('/pair/status', { requestId })).json(), { state: 'waiting', expiresAt: codes[0].expiresAt, triesLeft: MAX_ATTEMPTS - 1 });
  assert.strictEqual((await req('/pair/cancel', { requestId })).status, 200);
  r = await req('/pair/status', { requestId });
  assert.deepStrictEqual([r.status, (await r.json()).code], [410, 'pair_cancelled']);
  r = await fetch(`http://127.0.0.1:${port}/add`, { method: 'POST', headers: EXT, body: '{}' });
  assert.strictEqual((await r.json()).code, 'json_required');
});

/** A popup connected to the worker: collects what it is sent. */
function popupPort(fake) {
  const got = [];
  const port = { name: 'popup', sender: { id: 'self' }, onDisconnect: { addListener() {} }, postMessage: (m) => got.push(m) };
  fake.listeners['runtime.onConnect'](port);
  return { got, last: () => got.filter((m) => m.type === 'state').at(-1)?.conn };
}

const until = async (what, fn, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await fn()) return;
  assert.fail(`timed out waiting for ${what}`);
};

test('extension: a pairing survives the popup closing and the worker restarting, and Allow in the app finishes it', async (t) => {
  const app = await pairingServer(t);
  const first = loadBackground({}, { app: app.port });
  const popup = popupPort(first.fake);
  await until('unpaired', () => popup.last()?.state === 'unpaired');

  assert.strictEqual((await first.send({ type: 'pairStart' })).ok, true);
  const pairing = first.fake.session.conn?.pairing;
  assert.ok(pairing?.requestId, 'kept in session storage, not in the popup');
  assert.strictEqual(pairing.check, app.codes[0].check);
  assert.strictEqual(popup.last().pairing.requestId, pairing.requestId, 'the popup is told');

  const wrong = await first.send({ type: 'pairConfirm', code: app.codes[0].code === '000000' ? '111111' : '000000' });
  assert.strictEqual(wrong.code, 'pair_wrong_code');
  await until('the tries left', () => popup.last().pairing?.triesLeft === MAX_ATTEMPTS - 1);
  assert.match(popup.last().notice.text, /Wrong code/);

  // Chrome stops the worker (the popup closed); a new one starts with the same session.
  vm.runInContext('clearTimeout(pairTimer); pairTimer = -1; clearTimeout(pollTimer); pollTimer = -1; popups.clear()', first.ctx);
  await new Promise((r) => setTimeout(r, 100)); // let a request in flight land
  const second = loadBackground(first.fake.session, { app: app.port });
  t.after(() => second.fake.session.conn && (second.fake.session.conn.pairing = null));
  const reopened = popupPort(second.fake);
  await until('the waiting request in the new popup', () => reopened.last()?.pairing?.requestId === pairing.requestId);

  app.p.approve(pairing.requestId); // the person presses Allow in the app
  await until('ready', () => reopened.last()?.state === 'ready');
  assert.ok(second.fake.local.token, 'the token was collected');
  assert.strictEqual(app.p.check(second.fake.local.token).name, 'Chrome');
  assert.strictEqual(reopened.last().pairing, null);
  assert.strictEqual(reopened.last().notice.kind, 'ok');
});

test('extension: Deny in the app, or the app closing, shows why instead of nothing', async (t) => {
  const app = await pairingServer(t, '99.0.0');
  const w = loadBackground({}, { app: app.port });
  const popup = popupPort(w.fake);
  await until('unpaired', () => popup.last()?.state === 'unpaired');
  assert.strictEqual(popup.last().update, '99.0.0', 'the app ships a newer extension: the popup says so');
  await w.send({ type: 'pairStart' });
  app.p.deny(w.fake.session.conn.pairing.requestId);
  await until('the refusal', () => popup.last()?.notice?.text && !popup.last().pairing);
  assert.match(popup.last().notice.text, /refused/);

  // The app is gone: pressing Pair explains it (this click once did nothing).
  w.fake.local.port = 1;
  const r = await w.send({ type: 'pairStart' });
  assert.strictEqual(r.code, 'offline');
  assert.strictEqual(popup.last().state, 'offline');
  assert.match(popup.last().notice.text, /Start Rea DM first/);
});
