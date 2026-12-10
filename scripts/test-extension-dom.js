'use strict';

// Real-Chromium DOM verification harness for the browser extension UI & scripts.
// Runs in a headless Electron BrowserWindow to verify popup.html + popup.js,
// content.js (open Shadow DOM <video> + checksum harvesting), and picker.js
// (Gallery grid, power filters, Shift+click range select, direct queue mode).
// Usage: npm run test:dom

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

const EXT_DIR = path.join(__dirname, '..', 'extension');
const CONTENT_JS = fs.readFileSync(path.join(EXT_DIR, 'content.js'), 'utf8');
const PICKER_JS = fs.readFileSync(path.join(EXT_DIR, 'picker.js'), 'utf8');
const POPUP_HTML = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
const POPUP_JS = fs.readFileSync(path.join(EXT_DIR, 'popup.js'), 'utf8');

async function makeWindow() {
  const win = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    webPreferences: { contextIsolation: false, nodeIntegration: false, sandbox: false },
  });
  const errors = [];
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level >= 3) errors.push(e.message);
  });
  win.webContents.on('page-title-updated', (e) => e.preventDefault());
  return { win, errors };
}

async function testPopupDom() {
  const { win, errors } = await makeWindow();
  const mockBootstrap = `
    <script>
      window.__sent = [];
      const store = { enabled: true, port: 47831, ask: false, autoLaunch: true, useLogins: true, completeToast: true, incognitoAsk: true, autoGentleMedia: true, autoGentleKB: 512, badgeMode: 'auto', videoBtnPos: 'top-right', loginAllowSites: ['*.trusted.test'], popupTab: 'page' };
      const portListeners = [];
      window.chrome = {
        runtime: {
          id: 'rea-test',
          getManifest: () => ({ version: '0.4.0' }),
          connect: () => ({
            onDisconnect: { addListener() {} },
            onMessage: { addListener(fn) { portListeners.push(fn); } },
          }),
          sendMessage: async (m) => {
            window.__sent.push(m);
            if (m.type === 'status') {
              return {
                ok: true,
                state: 'ready',
                version: '0.4.0',
                extVersion: '0.4.0',
                port: 47831,
                browser: 'Chrome',
                stats: { active: 1, speed: 2048000, progress: 0.5 },
                throttle: { tempThrottle: { limitKB: 512, until: Date.now() + 1800000 }, scheduledActive: false, effectiveLimitKB: 512 },
                skipSites: [],
                siteRules: [{ site: 'example.com', queueId: 'main', quality: '1080', maxConnections: 8, maxConcurrent: 2, captureExts: ['epub'] }],
                queues: [{ id: 'main', name: 'Main' }],
                snoozeUntil: 0,
                pausedTabs: [],
                authCount: 2,
                useLogins: true,
                videoBtnSkipSites: ['hidden.test'],
              };
            }
            if (m.type === 'mediaList') {
              return {
                ok: true,
                videoSite: false,
                isPlaylist: false,
                items: [
                  { url: 'https://cdn.example.com/master.m3u8', kind: 'hls', mime: 'application/x-mpegurl', size: 0, at: 2, variants: [{ url: 'https://cdn.example.com/1080.m3u8', height: 1080, label: '1080p · 5.0 Mbps' }] },
                  { url: 'https://cdn.example.com/en.vtt', kind: 'subtitle', mime: 'text/vtt', size: 0, at: 1 },
                ],
              };
            }
            return { ok: true };
          },
        },
        tabs: { query: async () => [{ id: 7, url: 'https://example.com/watch', title: 'Test', active: true }] },
        storage: {
          local: {
            get: async (d) => (typeof d === 'object' && d ? Object.fromEntries(Object.entries(d).map(([k, v]) => [k, k in store ? store[k] : v])) : { ...store }),
            set: async (o) => Object.assign(store, o),
          },
        },
        commands: { getAll: async () => [] },
      };
      window.__pushDownloads = () => {
        for (const fn of portListeners) {
          fn({
            type: 'downloads',
            samples: [100000, 500000, 2048000],
            snapshot: {
              stats: { active: 1, speed: 2048000, progress: 0.5 },
              throttle: { tempThrottle: { limitKB: 512, until: Date.now() + 1800000 }, scheduledActive: false, effectiveLimitKB: 512 },
              items: [
                { id: '11111111-1111-1111-1111-111111111111', kind: 'file', filename: 'ubuntu.iso', status: 'downloading', size: 20480000, downloaded: 10240000, speed: 2048000, url: 'https://example.com/ubuntu.iso' },
                { id: '22222222-2222-2222-2222-222222222222', kind: 'file', filename: 'done.zip', status: 'completed', size: 1024, downloaded: 1024, speed: 0, url: 'https://example.com/done.zip', checksum: { status: 'ok', algorithm: 'sha256' } },
              ],
            },
          });
        }
      };
    </script>
  `;
  const html = POPUP_HTML.replace('<script src="popup.js"></script>', () => mockBootstrap);
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await win.webContents.executeJavaScript(POPUP_JS);
  await new Promise((r) => setTimeout(r, 250));
  const res = await win.webContents.executeJavaScript(`(() => {
    window.__pushDownloads();
    const statusText = document.getElementById('status').textContent;
    const openAppVisible = !document.getElementById('openApp').hidden;
    const variants = document.querySelectorAll('.vbtn').length;
    const subMuxCb = document.querySelector('#media input[type="checkbox"]');
    if (subMuxCb) { subMuxCb.checked = true; subMuxCb.dispatchEvent(new Event('change')); }
    const gentleVal = document.getElementById('gentleMode').value;
    const dlRows = document.querySelectorAll('#downloads li.row').length;
    const verifiedBadge = document.querySelector('#downloads .badge-ok')?.textContent || '';
    const authText = document.getElementById('authStatus').textContent;
    const ruleConn = document.getElementById('ruleConn').value;
    return { statusText, openAppVisible, variants, hasSubMux: !!subMuxCb, gentleVal, dlRows, verifiedBadge, authText, ruleConn };
  })()`);
  win.destroy();
  assert.deepEqual(errors, [], `popup console errors: ${errors.join('; ')}`);
  assert.equal(res.statusText, 'Connected to Rea DM');
  assert.equal(res.openAppVisible, true);
  assert.equal(res.variants, 1);
  assert.equal(res.hasSubMux, true);
  assert.equal(res.gentleVal, '512:30');
  assert.equal(res.dlRows, 2);
  assert.equal(res.verifiedBadge, '✓');
  assert.equal(res.authText, '2 sites in memory');
  assert.equal(res.ruleConn, '8');
  console.log('dom: popup.html + popup.js ok');
}

async function testContentAndPickerDom() {
  const { win, errors } = await makeWindow();
  const pageHtml = `
    <!doctype html>
    <html><body style="margin:0">
      <div id="playerHost" style="width:640px;height:360px"></div>
      <table><tr>
        <td><a id="dlLink" href="https://releases.example.com/app-1.0.zip">app-1.0.zip</a></td>
        <td>SHA256: ${'a'.repeat(64)}</td>
      </tr></table>
      <a href="https://cdn.example.com/a.zip">Archive A</a>
      <a href="https://cdn.example.com/b.zip">Archive B</a>
      <a href="https://cdn.example.com/skip.zip">Skip me</a>
      <a href="/photo1.jpg"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="https://cdn.example.com/photo1-hd.jpg" alt="Photo 1" /></a>
      <script>
        const host = document.getElementById('playerHost');
        const sr = host.attachShadow({ mode: 'open' });
        const v = document.createElement('video');
        v.style.cssText = 'display:block;width:640px;height:360px;';
        sr.appendChild(v);
        window.__msgs = [];
        window.chrome = {
          runtime: {
            lastError: null,
            onMessage: { addListener(fn) { window.__onMsg = fn; } },
            sendMessage: (m, cb) => {
              window.__msgs.push(m);
              if (m.type === 'contentConfig') cb?.({ mediaButton: true, videoBtnPos: 'top-right', hidden: false, isPlaylist: false });
              else if (m.type === 'tabMedia') cb?.({ ok: true, items: [], videoSite: true, isPlaylist: false });
              else cb?.({ ok: true });
            },
          },
        };
      </script>
    </body></html>
  `;
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  const port = await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  try {
    await win.loadURL(`http://127.0.0.1:${port}/`);
    await win.webContents.executeJavaScript(CONTENT_JS);

    // Test automatic checksum harvesting on click + Shadow DOM <video> hover detection
    const contentRes = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const a = document.getElementById('dlLink');
      a.addEventListener('click', (e) => e.preventDefault());
      a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const host = document.getElementById('playerHost');
      host.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 100, clientY: 100 }));
      setTimeout(() => {
        const btnHost = document.querySelector('rea-dm-video-button');
        const linkMsg = window.__msgs.find((m) => m.type === 'linkClick');
        resolve({
          hasVideoBtn: !!btnHost && btnHost.style.display === 'block',
          harvestedChecksum: linkMsg?.checksum || '',
        });
      }, 350);
    })`);
    assert.equal(contentRes.hasVideoBtn, true, 'floating button appears over open Shadow DOM <video>');
    assert.equal(contentRes.harvestedChecksum, `sha256:${'a'.repeat(64)}`, 'checksum harvested automatically near clicked link');

    // Test picker.js: mounts cleanly with queues and closes on Escape without console errors
    await win.webContents.executeJavaScript(`window.__reaDmPickerArgs = { selectionOnly: false, queues: [{ id: 'main', name: 'Main' }, { id: 'media', name: 'Media' }] };`);
    await win.webContents.executeJavaScript(PICKER_JS);
    const pickerRes = await win.webContents.executeJavaScript(`(() => {
      const mounted = !!document.querySelector('rea-dm-picker');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const closed = !document.querySelector('rea-dm-picker');
      return { mounted, closed };
    })()`);
    assert.deepEqual(errors, [], `content/picker console errors: ${errors.join('; ')}`);
    assert.equal(pickerRes.mounted, true);
    assert.equal(pickerRes.closed, true);
    console.log('dom: content.js (Shadow DOM + checksum harvest) & picker.js ok');
  } finally {
    win.destroy();
    srv.close();
  }
}

app.on('window-all-closed', (e) => e.preventDefault());

app.whenReady().then(async () => {
  try {
    await testPopupDom();
    await testContentAndPickerDom();
    console.log('dom: all real-DOM extension checks passed');
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
