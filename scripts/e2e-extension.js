'use strict';

// `npm run e2e`: the real app and a real Chrome with the unpacked extension,
// driven over the DevTools protocol against a small local test site.
//
// It checks what unit tests cannot: the pairing round trip, capture with its
// notice, duplicates, Alt+click, the popup, the link picker, the video button,
// Undo after Chrome stopped the extension's worker, and a fresh link for an
// expired address. Screenshots (light and dark) go to dist/e2e-shots.
//
// Needs: Electron (npm ci), Chrome or Chromium 126+ (CHROME_BIN to choose one)
// and, on Linux without a desktop, a display: `xvfb-run -a npm run e2e`.
// Everything runs on temporary folders; nothing touches your own app data.

const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const REPO = path.join(__dirname, '..');
const SHOTS = process.env.E2E_SHOTS || path.join(REPO, 'dist', 'e2e-shots');
const EXT_DEFAULT_PORT = 47831; // where the extension looks first
const SCAN = [47832, 47840]; // the rest of the range its "Find the app" scans
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[e2e]', ...a);

// ---------- processes: own group each, killed as a group ----------
// An earlier harness killed only the npm/electron wrapper; the app lived on,
// held the debugging port, and the next run talked to the old app.
const procs = [];
const dirs = [];
function cleanup() {
  for (const p of procs.splice(0)) {
    try {
      process.kill(-p.pid, 'SIGKILL');
    } catch {} // already gone
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function waitFor(what, fn, ms = 15000, every = 200) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(every);
  }
  throw new Error(`Timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const names = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const n of names) {
    try {
      if (path.isAbsolute(n)) {
        if (fs.existsSync(n)) return n;
      } else return execFileSync('which', [n], { encoding: 'utf8' }).trim();
    } catch {} // not installed under this name
  }
  throw new Error('No Chrome or Chromium found: set CHROME_BIN');
}

// ---------- the test site ----------
const hits = []; // { path, from: 'browser' | 'app' }
const SIZE = 8 * 1024 * 1024;
let token = 1; // the expiring link's current token
const expiring = new Set(); // open responses for the expiring file

function slowFile(req, res, total, onChunk) {
  const range = /bytes=(\d+)-/.exec(req.headers.range || '');
  const start = range ? +range[1] : 0;
  const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': total - start };
  if (range) headers['Content-Range'] = `bytes ${start}-${total - 1}/${total}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  let sent = start;
  const t = setInterval(() => {
    const n = Math.min(64 * 1024, total - sent);
    if (n <= 0 || res.destroyed) return clearInterval(t), res.end();
    res.write(Buffer.alloc(n, 7));
    sent += n;
    onChunk?.(sent);
  }, 40); // about 1.5 MB/s, so progress shows
  res.on('close', () => clearInterval(t));
}

const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  hits.push({ path: url.pathname + url.search, from: req.headers['sec-fetch-mode'] ? 'browser' : 'app' });
  const html = (body) => (res.writeHead(200, { 'Content-Type': 'text/html' }), res.end(`<!doctype html><meta charset=utf-8>${body}`));
  if (url.pathname === '/page.html') {
    return html(`<title>Test downloads</title><body style="font:16px sans-serif;padding:30px;background:#fff">
      <h1>Test downloads</h1>
      <p><a id="zip" href="/files/archive.zip">archive.zip</a></p>
      <p><a id="zip2" href="/files/second.zip">second.zip</a></p>
      <p><a href="/files/manual.pdf">manual.pdf</a> · <a href="/files/song.mp3">song.mp3</a> · <a href="/about.html">About</a></p>
      ${Array.from({ length: 12 }, (_, i) => `<a href="/files/part${i}.rar">part${i}.rar</a>`).join(' ')}`);
  }
  if (url.pathname === '/dark.html') {
    return html(`<title>Dark page</title><body style="font:16px sans-serif;padding:30px;background:#111;color:#eee">
      <a id="dl" style="color:#9cf" href="/files/dark.zip">dark.zip</a>`);
  }
  if (url.pathname === '/video.html') {
    return html(`<title>Test video</title><body style="margin:0;padding:30px;background:#fff">
      <video id="v" src="/media/clip.mp4" width="640" height="360" style="background:#000" muted></video>`);
  }
  if (url.pathname === '/expiring.html') {
    return html(`<title>Expiring link</title><body style="font:16px sans-serif;padding:30px">
      <a id="exp" href="/exp/data.zip?t=${token}">data.zip</a>`);
  }
  if (url.pathname === '/media/clip.mp4') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 4096 });
    return res.end(Buffer.alloc(4096));
  }
  if (url.pathname === '/exp/data.zip') {
    if (url.searchParams.get('t') !== String(token)) return res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Link expired');
    expiring.add(res);
    res.on('close', () => expiring.delete(res));
    return slowFile(req, res, SIZE);
  }
  if (url.pathname.startsWith('/files/')) return slowFile(req, res, SIZE);
  res.writeHead(404).end();
});

// ---------- DevTools protocol ----------
async function wsCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const wait = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && wait.has(m.id)) wait.get(m.id)(m), wait.delete(m.id);
  };
  return (method, params = {}) =>
    new Promise((r, j) => {
      const i = ++id;
      wait.set(i, (m) => (m.error ? j(new Error(`${method}: ${m.error.message}`)) : r(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
}

// Chrome over a pipe: Extensions.loadUnpacked is only offered there.
function pipeCdp(child) {
  let buf = '';
  let id = 0;
  const wait = new Map();
  const events = [];
  child.stdio[4].on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\0')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id && wait.has(m.id)) wait.get(m.id)(m), wait.delete(m.id);
      else events.push(m);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const i = ++id;
      wait.set(i, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
      child.stdio[3].write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  return { send, events };
}

async function main() {
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  // Ports: fail loudly instead of talking to something else.
  // With a Rea DM of your own on the default port, "Find the app" would find
  // that one: the extension is pointed at the test app instead and that part
  // is skipped (CI runs it). Nothing here talks to your app.
  const ownApp = !(await portFree(EXT_DEFAULT_PORT));
  if (ownApp) log(`port ${EXT_DEFAULT_PORT} is in use (your own Rea DM?): skipping the "find the app on another port" part`);
  let appPort = 0;
  for (let p = SCAN[0]; p <= SCAN[1] && !appPort; p++) if (await portFree(p)) appPort = p;
  if (!appPort) throw new Error(`No free port in ${SCAN[0]}-${SCAN[1]} for the app`);

  await new Promise((r, j) => (site.once('error', j), site.listen(0, '127.0.0.1', r)));
  const SITE = `http://127.0.0.1:${site.address().port}`;
  log('site', SITE, 'app port', appPort);

  // ---------- the app, on temporary data ----------
  const tmp = (name) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `rdm-e2e-${name}-`));
    dirs.push(d);
    return d;
  };
  const data = tmp('data');
  const dl = tmp('dl');
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ downloadDir: dl, showAddDialog: false, launchOnStartup: false, clipboardMonitor: false, serverPort: appPort, dnsMode: 'system' }));
  const electron = require('electron'); // the binary's path, outside Electron
  // --no-sandbox: a throwaway profile on a local test site; CI runners and fresh
  // clones often lack the setuid chrome-sandbox helper.
  const app = spawn(electron, ['.', '--no-sandbox', '--remote-debugging-port=0'], { cwd: REPO, env: { ...process.env, REA_DM_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  procs.push(app);
  let appErr = '';
  app.stderr.on('data', (d) => (appErr += d));
  app.on('exit', (code) => code && log(`app exited with ${code}`));
  const debugPort = await waitFor('the app to start', () => /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(appErr)?.[1], 30000);
  const appPage = await waitFor('the app window', async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find((t) => t.type === 'page' && /index\.html/.test(t.url)), 20000);
  const appCdp = await wsCdp(appPage.webSocketDebuggerUrl);
  const appEval = async (expr) => (await appCdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  const appList = () => appEval(`rdm.call('list').then(l => l.map(v => ({ id: v.id, filename: v.filename, status: v.status, url: v.url, error: v.error })))`);
  const appShot = async (name) => {
    const { data: png } = await appCdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(png, 'base64'));
  };
  await waitFor('the app API', () => appEval(`typeof rdm === 'object'`));
  log('app up');

  // ---------- Chrome with the extension ----------
  const profile = tmp('chrome');
  const chrome = spawn(findChrome(), ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1100,800', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], detached: true });
  procs.push(chrome);
  const { send, events } = pipeCdp(chrome);
  const { id: extId } = await send('Extensions.loadUnpacked', { path: path.join(REPO, 'extension') });
  const browserDl = tmp('browser-dl');
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: browserDl, eventsEnabled: true });
  log('extension', extId);

  async function openTab(url, { w = 1100, h = 800, dark = false } = {}) {
    const { targetId } = await send('Target.createTarget', { url });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] }, sessionId);
    await send('Runtime.enable', {}, sessionId);
    const tab = {
      targetId,
      sessionId,
      eval: async (expr) => {
        const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
      },
      shot: async (name) => {
        const { data: png } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
        fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(png, 'base64'));
      },
      mouse: async (x, y, { modifiers = 0, click = true } = {}) => {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers }, sessionId);
        if (!click) return;
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, modifiers }, sessionId);
      },
      center: (sel) => tab.eval(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`),
      activate: () => send('Target.activateTarget', { targetId }),
      close: () => send('Target.closeTarget', { targetId }),
    };
    await waitFor(`${url} to load`, () => tab.eval(`document.readyState === 'complete'`));
    return tab;
  }
  const POPUP = `chrome-extension://${extId}/popup.html`;
  const status = (popup) => popup.eval(`document.getElementById('status').textContent`);
  const fixButton = (popup, re) => popup.eval(`(() => { const b = [...document.querySelectorAll('#fix button')].find(b => ${re}.test(b.textContent)); b?.click(); return !!b; })()`);
  const names = async () => (await appList()).map((v) => v.filename);

  const steps = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    steps.push(name);
    if (process.env.E2E_DEBUG) log('   browser folder:', fs.readdirSync(browserDl).join(', '));
    log(`ok  ${name} (${Date.now() - t0} ms)`);
  };

  let popup = await openTab(POPUP, { w: 360, h: 560 });
  const monitor = process.env.E2E_DEBUG ? await openTab(POPUP, { w: 360, h: 560 }) : null;
  if (monitor) await monitor.eval(`window.seen = []; chrome.downloads.onCreated.addListener(d => seen.push([Date.now() % 100000, d.id, d.url, d.finalUrl, d.filename, d.mime, d.referrer].join(' | '))); chrome.downloads.onChanged.addListener(c => seen.push([Date.now() % 100000, 'changed', c.id, JSON.stringify(c)].join(' | '))); 1`);

  await step(ownApp ? 'popup reaches the app (finding it on another port skipped)' : 'popup says the app is not running, then finds it on another port', async () => {
    if (ownApp) {
      await popup.eval(`chrome.storage.local.set({ port: ${appPort} })`);
      await popup.eval(`location.reload()`);
      await sleep(300);
      await waitFor('unpaired state', async () => /^Pair with/.test(await status(popup)));
      return;
    }
    await waitFor('offline state', async () => /not running/.test(await status(popup)));
    await popup.shot('01-popup-offline');
    assert.ok(await fixButton(popup, /Find the app/));
    await waitFor('the port to be found', async () => +(await popup.eval(`document.getElementById('port').value`)) === appPort);
    await waitFor('unpaired state', async () => /^Pair with/.test(await status(popup)));
    await popup.shot('02-popup-unpaired');
  });

  const typeCode = (tab, code) => tab.eval(`(() => { const i = document.getElementById('code'); i.value = '${code}'; i.dispatchEvent(new Event('input')); })()`);
  const note = (tab) => tab.eval(`document.getElementById('note').hidden ? '' : document.getElementById('noteText').textContent`);

  await step('pairing: a wrong code says the tries left, and the request survives closing the popup', async () => {
    assert.ok(await fixButton(popup, /Pair with/));
    const code = await waitFor('the code in the app', async () => (await appEval(`document.querySelector('.pair-code')?.textContent || ''`)).replace(/\D/g, ''));
    const check = await appEval(`document.querySelector('.pair-check')?.textContent`);
    assert.match(check, /^[A-Z]{4}$/);
    await waitFor('the check word in the popup', async () => (await popup.eval(`document.querySelector('#fix .check')?.textContent`)) === check);
    await typeCode(popup, code === '000000' ? '111111' : '000000');
    await waitFor('the tries left in the popup', async () => /Wrong code/.test(await note(popup)) && /4 tries left/.test(await popup.eval(`document.getElementById('tries').textContent`)));
    await waitFor('the tries left in the app', async () => /4 tries left/.test(await appEval(`document.querySelector('.pair-body')?.textContent || ''`)));
    await appShot('03-app-pair-code');
    await popup.shot('03b-popup-wrong-code');
    // The toolbar popup closes as soon as the app window takes focus: the request must outlive it.
    await popup.close();
    popup = await openTab(POPUP, { w: 360, h: 560 });
    await waitFor('the waiting request in the reopened popup', async () => (await popup.eval(`document.querySelector('#fix .check')?.textContent`)) === check);
    assert.match(await popup.eval(`document.getElementById('tries').textContent`), /4 tries left/);
    await typeCode(popup, code);
    await waitFor('ready state', async () => /Connected/.test(await status(popup)) && (await popup.eval(`document.getElementById('fix').hidden`)));
    await waitFor('the app code window to close', async () => !(await appEval(`!!document.querySelector('.pair-code')`)));
    await popup.shot('04-popup-ready');
    const browsers = JSON.parse(fs.readFileSync(path.join(data, 'browsers.json'), 'utf8'));
    assert.strictEqual(browsers.length, 1, 'paired browser saved in browsers.json');
    assert.ok(!('pairedBrowsers' in JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'))), 'not in settings.json');
    await popup.close();
  });

  const page = await openTab(`${SITE}/page.html`);
  await page.activate();

  await step('a link click goes to the app, with a notice in the page', async () => {
    await page.eval(`document.getElementById('zip').click()`);
    await waitFor('archive.zip in the app', async () => (await names()).includes('archive.zip'));
    await waitFor('the notice', () => page.eval(`!!document.querySelector('rea-dm-notice')`));
    await page.shot('05-page-sent');
  });

  await step('the same link again says it is already there', async () => {
    await sleep(4800); // the first notice closes
    await page.eval(`document.getElementById('zip').click()`);
    await sleep(1500);
    await page.shot('06-page-duplicate');
    assert.strictEqual((await names()).filter((n) => n === 'archive.zip').length, 1);
  });

  await step('Alt+click keeps the download in the browser', async () => {
    const { x, y } = await page.center('#zip2');
    await page.mouse(x, y, { modifiers: 1 });
    await waitFor('the browser to download second.zip', () => hits.some((h) => h.path === '/files/second.zip' && h.from === 'browser'), 8000);
    await sleep(1000);
    assert.ok(!(await names()).includes('second.zip'));
  });

  await step('popup lists the downloads (light and dark)', async () => {
    for (const dark of [false, true]) {
      popup = await openTab(POPUP, { w: 360, h: 560, dark });
      await popup.eval(`document.getElementById('tab-downloads').click()`);
      await waitFor('rows', () => popup.eval(`document.querySelectorAll('#downloads li').length > 0`));
      await popup.shot(`07-popup-downloads-${dark ? 'dark' : 'light'}`);
      await popup.eval(`document.getElementById('tab-settings').click()`);
      await popup.shot(`08-popup-settings-${dark ? 'dark' : 'light'}`);
      await popup.eval(`document.getElementById('tab-page').click()`);
      if (!dark) await popup.close();
    }
  });

  await step('the link picker opens on the page', async () => {
    const tabId = await popup.eval(`chrome.tabs.query({}).then(t => t.find(x => (x.url || '').includes('/page.html')).id)`);
    await popup.eval(`chrome.runtime.sendMessage({ type: 'pickLinks', tabId: ${tabId} })`);
    await waitFor('the picker', () => page.eval(`!!document.querySelector('rea-dm-picker')`));
    await page.shot('09-page-picker');
    await page.eval(`document.querySelector('rea-dm-picker')?.remove()`);
  });

  await step('Undo still works after Chrome stopped the extension worker', async () => {
    await page.eval(`document.querySelector('a[href="/files/part0.rar"]').click()`);
    await waitFor('part0.rar in the app', async () => (await names()).includes('part0.rar'));
    const isPart0 = (op) => op?.[0] === 'undo' && /part0\.rar$/.test(op[1].url);
    const id = await waitFor('its Undo button in session storage', async () => {
      const t = (await popup.eval(`chrome.storage.session.get('toasts')`)).toasts || {};
      return Object.keys(t).find((k) => isPart0(t[k].ops['0']));
    });
    const workers = async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.type === 'service_worker' && t.url.includes(extId));
    assert.strictEqual((await workers()).length, 1, 'the worker runs');
    await send('ServiceWorker.enable', {}, popup.sessionId);
    await send('ServiceWorker.stopAllWorkers', {}, popup.sessionId);
    await waitFor('the worker to stop', async () => (await workers()).length === 0, 5000);
    const r = await popup.eval(`chrome.runtime.sendMessage({ type: 'toastAction', id: '${id}', key: '0' })`);
    assert.ok(r?.ok, `undo answered ${JSON.stringify(r)}`);
    await waitFor('part0.rar to leave the app', async () => !(await names()).includes('part0.rar'));
    await waitFor('the browser to download part0.rar', () => hits.some((h) => h.path === '/files/part0.rar' && h.from === 'browser'), 8000);
  });

  await step('notice and button on a dark page', async () => {
    const dark = await openTab(`${SITE}/dark.html`, { dark: true });
    await dark.activate();
    await dark.eval(`document.getElementById('dl').click()`);
    await waitFor('the notice', () => dark.eval(`!!document.querySelector('rea-dm-notice')`));
    await sleep(300);
    await dark.shot('10-dark-page-notice');
    await dark.close();
  });

  await step('the video button shows on hover and sends the video', async () => {
    const video = await openTab(`${SITE}/video.html`);
    await video.activate();
    const { x, y } = await video.center('#v');
    for (let i = 0; i < 5; i++) await video.mouse(x + i, y, { click: false });
    await waitFor('the video button', () => video.eval(`document.querySelector('rea-dm-video-button')?.style.display === 'block'`), 5000);
    await video.shot('11-video-button');
    const btn = await video.eval(`(() => { const r = document.querySelector('rea-dm-video-button').getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; })()`);
    await video.mouse(btn.x, btn.y);
    await waitFor('the app to show the video', async () => (await appEval(`document.querySelector('#modal-root')?.childElementCount || 0`)) > 0 || (await names()).some((n) => /clip/.test(n)), 10000);
    await appShot('12-app-video');
    await appEval(`document.querySelector('#modal-root .modal-overlay, #modal-root > *')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await video.close();
  });

  await step('an expired link gets a fresh one from its page', async () => {
    const exp = await openTab(`${SITE}/expiring.html`);
    await exp.activate();
    await exp.eval(`document.getElementById('exp').click()`);
    const item = await waitFor('data.zip in the app', async () => (await appList()).find((v) => v.filename === 'data.zip'));
    await waitFor('the app to fetch it', () => expiring.size > 0, 8000);
    token = 2; // the site's link expires...
    for (const res of expiring) res.destroy(); // ...and cuts the running transfer
    await waitFor('the app to report the expired link', async () => (await appList()).find((v) => v.id === item.id)?.status === 'error', 30000);
    await exp.close();

    popup = await openTab(POPUP, { w: 360, h: 560 });
    await popup.eval(`document.getElementById('tab-downloads').click()`);
    const sel = `button[title="Get a fresh link from its page"]`;
    await waitFor('the fresh-link button', () => popup.eval(`!!document.querySelector('${sel}')`));
    await popup.shot('13-popup-fresh-link');
    await popup.eval(`document.querySelector('${sel}').click()`);
    const pageTarget = await waitFor('the page to reopen', async () => (await send('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url.includes('/expiring.html')));
    const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await waitFor('the reopened page', async () => (await send('Runtime.evaluate', { expression: `!!document.getElementById('exp')`, returnByValue: true }, sessionId)).result.value);
    await send('Runtime.evaluate', { expression: `document.getElementById('exp').click()` }, sessionId);
    try {
      await waitFor('the app to take the fresh link', async () => {
        const v = (await appList()).find((x) => x.id === item.id);
        return v && /t=2/.test(v.url) && v.status !== 'error';
      }, 15000);
    } catch (e) {
      log('item now', JSON.stringify((await appList()).find((x) => x.id === item.id)));
      log('site hits', JSON.stringify(hits.filter((h) => h.path.startsWith('/exp'))));
      throw e;
    }
  });

  await step('removing the pairing in the app shows at once; Allow in the app pairs again', async () => {
    popup = await openTab(POPUP, { w: 360, h: 560 });
    await waitFor('ready', async () => /Connected/.test(await status(popup)));
    const [b] = (await appEval(`rdm.call('captureStatus')`)).browsers;
    await appEval(`rdm.call('revokeBrowser', ${JSON.stringify(b.id)})`);
    await waitFor('the open popup to show unpaired', async () => /^Pair with/.test(await status(popup)), 30000); // a held long poll answers within 20 s
    assert.ok(await fixButton(popup, /Pair with/));
    await waitFor('the Allow button in the app', () => appEval(`!!document.querySelector('.pair-check')`));
    await appEval(`[...document.querySelectorAll('#modal-root footer button')].find(b => b.textContent === 'Allow').click()`);
    await waitFor('ready without typing', async () => /Connected/.test(await status(popup)));
    await waitFor('the app dialog to close', async () => !(await appEval(`!!document.querySelector('.pair-check')`)));
    assert.match(await note(popup), /Paired/);
    await popup.shot('15-popup-paired-by-allow');
  });

  await step('the toolbar popup itself opens', async () => {
    const opened = await popup.eval(`chrome.action.openPopup().then(() => 'ok', (e) => e.message)`);
    if (opened !== 'ok') return log(`   skipped: Chrome would not open the toolbar popup here (${opened})`);
    await waitFor('a second popup page', async () => (await send('Target.getTargets')).targetInfos.filter((t) => t.url === POPUP).length >= 2);
  });

  await appShot('14-app-list');
  if (monitor) for (const l of await monitor.eval('seen')) log('dl', l);
  // Downloads the extension took over leave nothing in the browser's folder,
  // not even a .crdownload stub. (Headless Chrome sometimes leaves a
  // "downloads.html.crdownload" of its own: no download reported to the
  // extension or to DevTools has that name, so it is not checked here.)
  await sleep(500);
  const taken = ['archive.zip', 'dark.zip', 'data.zip'];
  const left = fs.readdirSync(browserDl).filter((f) => taken.some((t) => f === t || f.startsWith(`${t}.`) || f.startsWith(`${t.replace('.zip', '')} (`)));
  assert.deepStrictEqual(left, [], `the browser kept files the app took over: ${left}`);
  const exceptions = events.filter((e) => e.method === 'Runtime.exceptionThrown');
  for (const e of exceptions) log('page exception', e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
  await step('the app closing shows in the open popup, without reopening it', async () => {
    process.kill(-app.pid, 'SIGKILL');
    await waitFor('offline in the open popup', async () => /not running/.test(await status(popup)), 10000);
    await popup.shot('16-popup-app-closed');
  });
  log(`done: ${steps.length} steps passed; screenshots in ${SHOTS}`);
}

main()
  .catch((e) => {
    console.error('[e2e] FAILED', e);
    process.exitCode = 1;
  })
  .finally(() => {
    cleanup();
    site.closeAllConnections();
    site.close();
    setTimeout(() => process.exit(), 200).unref();
  });
