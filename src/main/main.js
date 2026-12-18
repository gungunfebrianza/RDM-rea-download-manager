'use strict';

// Give libuv enough worker threads so 8+ simultaneous file writes and fsyncs
// do not queue behind the default 4. Must be set before any I/O starts.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, clipboard, Notification, safeStorage, screen, nativeTheme, powerSaveBlocker, powerMonitor, net: electronNet } = require('electron');
const { Manager } = require('../core/manager');
const { MediaTools } = require('../core/media');
const { extractUrls, extOf } = require('../core/rules');
const { filenameFromUrl, configureHttp, buildHeaders } = require('../core/http');
const { resolveDohEndpoint } = require('../core/dns');
const { startCaptureServer } = require('./capture-server');
const { createCaptureHandlers } = require('./capture-handlers');
const { Pairing, fileStore, endingMessage } = require('./pairing');
const { appIcon, trayIcon } = require('./icon');
const clipText = require('./clipboard-text');
const { createLog } = require('./log');
const { installNativeHost, getNativeHostStatus } = require('./native-host');

const APP_NAME = 'Rea Download Manager';
const RENDERER_HTML = path.join(__dirname, '..', 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER_HTML).href;
let win = null;
let tray = null;
let manager = null;
let quitting = false;
let captureServer = null;
let clipboardTimer = null;
let lastClipboard = '';
let tools = null;
let trayActive = false;
let progressSkipped = false;
let boundsTimer = null;
let lastQueueProgressAt = 0;
let sleepBlockerId = null;
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

// ---------- main-thread watchdog ----------
// Anything synchronous that hangs (a clipboard read did once) freezes the window,
// tray and every download. Log each stall so a freeze leaves a trace.
const HEARTBEAT_MS = 500;
const STALL_MS = 2000;
let heartbeatTimer = null;
let longestStall = 0;
let heartbeatExpected = 0;
let log = null; // created once the data folder is known; see below
let resumeRetryTimer = null;
function scheduleReconnectRetry(reason) {
  if (!manager || manager.settings.autoResumeOnReconnect === false) return;
  clearTimeout(resumeRetryTimer);
  resumeRetryTimer = setTimeout(() => {
    resumeRetryTimer = null;
    if (!manager || quitting) return;
    const ids = manager.retryTransientFailed();
    if (ids.length) {
      log.info(`Auto-resumed ${ids.length} network-failed download(s) after ${reason}`);
      emit('toast', { kind: 'ok', text: `Resumed ${ids.length} download${ids.length === 1 ? '' : 's'} after ${reason}` });
    }
  }, 3000);
  resumeRetryTimer.unref?.();
}

function startHeartbeat() {
  heartbeatExpected = Date.now() + HEARTBEAT_MS;
  // Time asleep is not a stall; also retry transient network failures once Wi-Fi wakes.
  powerMonitor.on('resume', () => {
    heartbeatExpected = Date.now() + HEARTBEAT_MS;
    scheduleReconnectRetry('wake from sleep');
  });
  let cpuBefore = process.cpuUsage();
  heartbeatTimer = setInterval(() => {
    const now = Date.now();
    const late = now - heartbeatExpected;
    heartbeatExpected = now + HEARTBEAT_MS;
    const cpu = process.cpuUsage(cpuBefore);
    cpuBefore = process.cpuUsage();
    if (late > longestStall) longestStall = late;
    if (late >= STALL_MS) log.warn(stallReport(late, (cpu.user + cpu.system) / 1000));
  }, HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}
/**
 * Says whose fault a stall was. A main process that spent the gap on its own
 * CPU work was busy (a bug to find); one that barely ran was starved: the
 * machine was overloaded, or the app runs at a low priority (started from a
 * niced shell, for one). Both read the same in a bare "blocked" line.
 */
function stallReport(lateMs, cpuMs) {
  const span = lateMs + HEARTBEAT_MS;
  const share = Math.round((100 * cpuMs) / span);
  const why =
    share >= 50
      ? 'busy with its own work'
      : `starved: it ran ${share}% of that time; load ${os.loadavg()[0].toFixed(1)} on ${os.cpus().length} cores, priority ${os.getPriority()}`;
  return `Main process was blocked for ${lateMs} ms (${why})`;
}

const pathExists = (p) =>
  fsp.access(p).then(
    () => true,
    () => false
  );

function syncPowerBlocker() {
  const want = !!(manager?.settings.preventSleep && manager.hasActive());
  if (want && (sleepBlockerId == null || !powerSaveBlocker.isStarted(sleepBlockerId))) {
    sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!want && sleepBlockerId != null && powerSaveBlocker.isStarted(sleepBlockerId)) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
  }
}

// Packaged builds ship the extension next to app.asar, where Chrome can load it.
// Portable .exe builds unpack to a random Temp folder that is deleted on exit, so
// mirror the bundled extension into the persistent userData folder next to the exe.
const bundledExtensionDir = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(app.getAppPath(), 'extension');

let portableExtensionSynced = false;
function syncPortableExtension() {
  if (!app.isPackaged || !process.env.PORTABLE_EXECUTABLE_DIR) return bundledExtensionDir();
  const src = path.join(process.resourcesPath, 'extension');
  const dst = path.join(app.getPath('userData'), 'extension');
  if (!portableExtensionSynced) {
    try {
      if (fs.existsSync(src)) {
        // Skip redundant recursive fs.cpSync when the mirrored extension already matches manifest version & mtime.
        let needsCopy = true;
        try {
          const srcM = fs.statSync(path.join(src, 'manifest.json'));
          const dstM = fs.statSync(path.join(dst, 'manifest.json'));
          if (srcM.size === dstM.size && fs.readFileSync(path.join(src, 'manifest.json'), 'utf8') === fs.readFileSync(path.join(dst, 'manifest.json'), 'utf8')) {
            const srcBg = fs.statSync(path.join(src, 'background.js'));
            const dstBg = fs.statSync(path.join(dst, 'background.js'));
            if (srcBg.size === dstBg.size && Math.abs(srcBg.mtimeMs - dstBg.mtimeMs) < 2000) needsCopy = false;
          }
        } catch {} // destination missing or incomplete: copy fresh
        if (needsCopy) {
          fs.mkdirSync(dst, { recursive: true });
          fs.cpSync(src, dst, { recursive: true, force: true });
        }
        portableExtensionSynced = true;
      }
    } catch (err) {
      log?.warn?.(`Could not sync portable extension folder: ${err.message}`);
      return src;
    }
  }
  return dst;
}

const extensionDir = () => (app.isPackaged && process.env.PORTABLE_EXECUTABLE_DIR ? syncPortableExtension() : bundledExtensionDir());

// Portable / development mode: keep settings and the list in a chosen folder.
if (process.env.REA_DM_DATA) app.setPath('userData', path.resolve(process.env.REA_DM_DATA));
// The portable .exe keeps its list, settings and tools next to itself.
else if (process.env.PORTABLE_EXECUTABLE_DIR) app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'Rea DM Data'));
// Kept in the data folder so a portable copy keeps its log beside it.
log = createLog(path.join(app.getPath('userData'), 'logs', 'main.log'));

async function showLog() {
  await log.flush();
  if (await pathExists(log.file)) shell.showItemInFolder(log.file);
  else shell.openPath(path.dirname(log.file));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    showWindow();
    const urls = extractUrls(argv.slice(1).join(' '));
    for (const url of urls) emit('capture', { url });
  });
}

app.setAppUserModelId('dev.rea.downloadmanager');
// rea-dm://open lets the browser extension start the app when it is closed.
if (app.isPackaged) app.setAsDefaultProtocolClient('rea-dm');
app.on('open-url', (e) => {
  e.preventDefault(); // macOS: rea-dm:// links arrive here instead of argv
  if (app.isReady() && win) showWindow();
});

function emit(name, payload) {
  if (win && !win.isDestroyed()) win.webContents.send('rdm:event', name, payload);
}

function isWindowShown() {
  return !!(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
}

function updateTaskbarProgress(list) {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  if (!list.length) return win.setProgressBar(-1);
  const sized = list.filter((v) => v.size > 0);
  const frac = sized.length ? sized.reduce((n, v) => n + v.downloaded, 0) / sized.reduce((n, v) => n + v.size, 0) : -1;
  win.setProgressBar(frac >= 0 ? frac : 2);
}

// Progress ticks are skipped while hidden/minimized; send one snapshot when shown again.
function syncVisibleProgress() {
  if (!progressSkipped || !manager || !isWindowShown()) return;
  progressSkipped = false;
  const active = [...manager.items.values()].filter((d) => d.running).map((d) => manager.view(d));
  if (active.length) emit('progress', active);
  updateTaskbarProgress(active);
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const VIDEO_SITES = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|tiktok\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|reddit\.com|bilibili\.com|soundcloud\.com)$/i;
function isVideoUrl(url) {
  try {
    const u = new URL(url);
    return VIDEO_SITES.test(u.hostname) || /\.(m3u8|mpd)$/i.test(u.pathname);
  } catch {
    return false;
  }
}

function windowBgColor() {
  const req = manager?.settings.theme || 'dark';
  const light = req === 'light' || (req === 'system' && !nativeTheme.shouldUseDarkColors);
  return light ? '#f5f7fb' : '#14161b';
}

function createWindow() {
  const saved = manager?.settings.windowBounds;
  const visibleBounds = saved && screen.getAllDisplays().some(({ workArea }) =>
    saved.x < workArea.x + workArea.width && saved.x + saved.width > workArea.x && saved.y < workArea.y + workArea.height && saved.y + saved.height > workArea.y
  );
  win = new BrowserWindow({
    width: visibleBounds ? saved.width : 1180,
    height: visibleBounds ? saved.height : 720,
    ...(visibleBounds ? { x: saved.x, y: saved.y } : {}),
    minWidth: 820,
    minHeight: 480,
    title: APP_NAME,
    icon: appIcon(),
    backgroundColor: windowBgColor(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(RENDERER_HTML);
  const showOnStart = () => {
    if (win && !win.isVisible() && !process.argv.includes('--hidden')) win.show();
  };
  win.once('ready-to-show', showOnStart);
  // ready-to-show does not always fire; never leave the first window hidden.
  win.webContents.once('did-finish-load', showOnStart);
  win.on('close', (e) => {
    if (!quitting && manager.settings.closeToTray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('show', syncVisibleProgress);
  win.on('restore', syncVisibleProgress);
  win.on('closed', () => (win = null));
  const rememberBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isMaximized() && !win.isMinimized()) manager.updateWindowBounds(win.getBounds());
    }, 500);
  };
  win.on('move', rememberBounds);
  win.on('resize', rememberBounds);
  // Hardening: never navigate the UI window away or attach webviews.
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== RENDERER_URL) e.preventDefault();
  });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
  // Links clicked inside the UI open in the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

let trayStats = { active: 0, speed: 0 };
let updateTrayMenu = () => {};

function buildTray() {
  tray = new Tray(trayIcon(false));
  tray.setToolTip(APP_NAME);
  const preset = (kb, label) => ({
    label,
    type: 'radio',
    checked: kb === 0 ? !manager.settings.speedLimiterOn : manager.settings.speedLimiterOn && manager.settings.speedLimitKB === kb,
    click: () => manager.updateSettings({ speedLimiterOn: kb > 0, ...(kb ? { speedLimitKB: kb } : {}) }),
  });
  const menu = () => {
    const s = manager.settings;
    const statusLabel = trayStats.active
      ? `${trayStats.active} active · ${(trayStats.speed / 1048576).toFixed(2)} MB/s`
      : 'Idle';
    return Menu.buildFromTemplate([
      { label: statusLabel, enabled: false },
      { type: 'separator' },
      { label: 'Open ' + APP_NAME, click: showWindow },
      { label: 'Add URL…', click: () => (showWindow(), emit('menu', 'add')) },
      { type: 'separator' },
      {
        label: s.speedLimiterOn ? `Speed limiter (${s.speedLimitKB} KB/s)` : 'Speed limiter',
        submenu: [
          preset(0, 'Unlimited'),
          preset(512, '512 KB/s'),
          preset(2048, '2 MB/s'),
          preset(5120, '5 MB/s'),
          preset(10240, '10 MB/s'),
        ],
      },
      {
        label: 'Resume standalone paused',
        click: () => {
          for (const d of manager.items.values()) {
            if (!d.running && d.r.status === 'paused' && !d.r.queueId) d.start();
          }
        },
      },
      { label: 'Stop all downloads', click: () => manager.pauseAll() },
      { type: 'separator' },
      { label: 'Show log file', click: () => showLog() },
      { label: 'Exit', click: quit },
    ]);
  };
  updateTrayMenu = () => tray?.setContextMenu(menu());
  updateTrayMenu();
  manager.on('settings', updateTrayMenu);
  tray.on('right-click', () => tray?.popUpContextMenu(menu()));
  tray.on('click', showWindow);
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------- clipboard monitor ----------

let captureExtSet = new Set();
let captureExtRef = null;
function getCaptureExtSet() {
  if (captureExtRef !== manager.settings.captureExts) {
    captureExtRef = manager.settings.captureExts;
    captureExtSet = new Set(captureExtRef || []);
  }
  return captureExtSet;
}

async function readClipboardText() {
  try {
    return (await clipText.readText()) || '';
  } catch {
    return '';
  }
}

// Poll every second while someone is at the machine; slow down when the system has
// been idle (nobody is copying links) or the clipboard helper keeps timing out.
const CLIP_FAST_MS = 1000;
const CLIP_IDLE_MS = 5000;
const CLIP_IDLE_AFTER_S = 120;
function clipboardDelay() {
  if (!clipText.canRead()) return 30000; // re-checks for a newly installed helper
  let ms = CLIP_FAST_MS;
  try {
    if (powerMonitor.getSystemIdleTime() >= CLIP_IDLE_AFTER_S) ms = CLIP_IDLE_MS;
  } catch {} // not supported on this platform: keep the normal pace
  return Math.max(ms, clipText.backoffMs());
}

let clipboardGen = 0; // bumps on every start/stop so an in-flight poll cannot fork a second loop
function stopClipboardMonitor() {
  clipboardGen++;
  if (clipboardTimer) clearTimeout(clipboardTimer);
  clipboardTimer = null;
  clipText.stopWatch();
}

async function pollClipboard() {
  if (!manager.settings.clipboardMonitor) return;
  if (!clipText.changed()) return; // only where changes can be watched (wlroots Wayland)
  const text = await readClipboardText();
  if (!text || text === lastClipboard) return;
  lastClipboard = text;
  if (text.length > 4096) return;
  const exts = getCaptureExtSet();
  const watchVideos = !!manager.settings.clipboardWatchVideos;
  const url = extractUrls(text).find((u) => exts.has(extOf(filenameFromUrl(u) || '')) || (watchVideos && isVideoUrl(u)));
  if (!url) return;
  const open = () => {
    showWindow();
    emit('capture', { url, source: 'clipboard' });
  };
  if (manager.settings.clipboardBringToFront || isWindowShown()) open();
  else if (Notification.isSupported()) {
    const notice = new Notification({ title: 'Download link detected', body: 'Click to review it in Rea Download Manager', icon: appIcon(), silent: true });
    notice.on('click', open);
    notice.show();
  }
}

function startClipboardMonitor() {
  stopClipboardMonitor();
  const hint = clipText.missingHelperHint();
  if (hint) log.warn(`Clipboard monitor is off: ${hint}`);
  if (manager.settings.clipboardMonitor) {
    readClipboardText().then((t) => (lastClipboard = t));
  } else {
    lastClipboard = '';
  }
  // One read at a time: the next poll is scheduled only after this one finishes.
  const gen = clipboardGen;
  const loop = () => {
    clipboardTimer = setTimeout(async () => {
      try {
        await pollClipboard();
      } catch {
        // Transient clipboard locks on Windows must never crash the main process.
      }
      if (gen === clipboardGen && !quitting) loop();
    }, clipboardDelay());
  };
  loop();
}

// ---------- browser capture ----------

let captureState = { port: 0, ok: false, error: null };

function setCaptureState(state) {
  captureState = state;
  emit('capture-status', captureStatus());
}

function closeCaptureServer() {
  if (!captureServer) return;
  const s = captureServer;
  captureServer = null;
  s.closeAllConnections?.();
  s.close();
}

// The app window follows every pairing request: it shows the code and the
// Allow button when one starts, the tries left after a wrong code, and why it
// ended. The same events go to the log, so a failed pairing leaves a trace.
function onPairingEvent(e) {
  if (e.type === 'request') {
    showWindow();
    log.info(`Pairing requested by ${e.request.name}`);
  } else if (e.type === 'update' && !e.request.approved) {
    log.info(`Pairing with ${e.request.name}: wrong code, ${e.request.triesLeft} tries left`);
  } else if (e.type === 'end') {
    log.info(`Pairing with ${e.name} ended: ${e.reason}`);
    e = { ...e, message: e.reason === 'paired' ? `Paired with ${e.name}` : endingMessage(e.reason) };
  }
  emit('pair', e);
  if (e.type === 'end') emit('capture-status', captureStatus()); // the diagnostics line in Options
}

// The extension version this app ships (resources/extension in a build).
let bundledExtension = null;
function bundledExtensionVersion() {
  if (bundledExtension != null) return bundledExtension;
  const dir = app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(__dirname, '..', '..', 'extension');
  try {
    bundledExtension = String(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).version || '');
  } catch {
    bundledExtension = '';
  }
  return bundledExtension;
}

let pairing = null;
function getPairing() {
  if (pairing) return pairing;
  const browserFile = fileStore(path.join(app.getPath('userData'), 'browsers.json'), manager.legacyPairedBrowsers);
  pairing = new Pairing({
    store: {
      load: () => browserFile.load(),
      save: (list) => {
        browserFile.save(list);
        emit('capture-status', captureStatus());
      },
    },
    onEvent: onPairingEvent,
  });
  return pairing;
}

function captureStatus() {
  const p = getPairing();
  return { ...captureState, browsers: p.list(), lastSeen: p.lastSeen(), lastPairing: p.last, pairingRequests: p.requests().length, bundledExtension: bundledExtensionVersion() };
}

function startCapture() {
  closeCaptureServer();
  const port = manager.settings.serverPort;
  captureState = { port, ok: false, error: null };
  const handlers = createCaptureHandlers({
    manager,
    ui: {
      version: app.getVersion(),
      bundledExtension: bundledExtensionVersion(),
      showWindow,
      emit,
      openFile: (id) => api.openFile(id),
      showInFolder: (id) => api.showInFolder(id),
    },
  });
  captureServer = startCaptureServer(
    port,
    handlers,
    (err) =>
      setCaptureState({
        port,
        ok: false,
        error: err.code === 'EADDRINUSE' ? `port ${port} is already used by another program` : err.message,
      }),
    { pairing: getPairing() }
  );
  captureServer.once('listening', () => setCaptureState({ port, ok: true, error: null }));
}

// ---------- power actions after a queue ----------

function powerAction(action) {
  const win32 = process.platform === 'win32';
  const cmds = {
    shutdown: win32 ? ['shutdown', ['/s', '/t', '0']] : ['systemctl', ['poweroff']],
    sleep: win32 ? ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']] : ['systemctl', ['suspend']],
  };
  const cmd = cmds[action];
  if (!cmd) return;
  manager.flush(true);
  execFile(cmd[0], cmd[1], (err) => err && emit('toast', { kind: 'error', text: `${action} failed: ${err.message}` }));
}

// ---------- start with Windows ----------

function syncHostResolver() {
  if (typeof app.configureHostResolver !== 'function') return;
  const s = manager.settings;
  try {
    const endpoint = resolveDohEndpoint({ mode: s.dnsMode, customUrl: s.dnsCustomUrl });
    if (endpoint) app.configureHostResolver({ secureDnsMode: 'secure', secureDnsServers: [endpoint] });
    else app.configureHostResolver({ secureDnsMode: 'automatic' });
  } catch (err) {
    log.warn(`Could not apply the DNS setting: ${err.message}`);
  }
}

function syncLoginItem() {
  if (!app.isPackaged) return; // a development run must not register electron.exe
  app.setLoginItemSettings({
    openAtLogin: !!manager.settings.launchOnStartup,
    // The portable .exe unpacks to a new temp folder on each run, so execPath
    // would stop existing after exit: name the portable file itself.
    path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
    args: ['--hidden'],
  });
}

// ---------- saved logins ----------

// Cookies and passwords in downloads.json are encrypted with the OS (DPAPI on Windows),
// so a copy of the file is useless on another account or machine. If encryption is
// not available they are not saved at all.
function makeVault() {
  const ok = safeStorage.isEncryptionAvailable();
  return {
    encrypt: (text) => (ok ? safeStorage.encryptString(text).toString('base64') : null),
    decrypt: (text) => safeStorage.decryptString(Buffer.from(text, 'base64')),
  };
}

// ---------- IPC ----------

const pendingProbes = new Map(); // token -> AbortController

const api = {
  list: () => manager.list(),
  settings: () => manager.settings,
  captureStatus: () => captureStatus(),
  revokeBrowser: (id) => getPairing().revoke(id),
  pairingRequests: () => getPairing().requests(),
  approvePairing: (requestId) => getPairing().approve(String(requestId)),
  denyPairing: (requestId) => getPairing().deny(String(requestId)),
  openSourcePage: (id) => {
    const r = manager.get(id).r;
    const page = r.sourcePage || r.referer;
    if (page && /^https?:/i.test(page)) shell.openExternal(page);
  },
  clipboardStatus: () => ({ canRead: clipText.canRead(), hint: clipText.missingHelperHint() }),
  showLog: () => showLog(),
  updateSettings: (patch) => {
    const before = manager.settings.serverPort;
    const wasClip = manager.settings.clipboardMonitor;
    const s = manager.updateSettings(patch);
    if (!wasClip && s.clipboardMonitor) readClipboardText().then((t) => (lastClipboard = t));
    if ('launchOnStartup' in patch) syncLoginItem();
    if ('dnsMode' in patch || 'dnsCustomUrl' in patch) syncHostResolver();
    if ('preventSleep' in patch) syncPowerBlocker();
    if (s.serverPort !== before) startCapture();
    return s;
  },
  testDns: (cfg) => manager.testDns(cfg),
  restoreRecords: (records) => manager.restoreRecords(records),
  probe: (url, extra = {}, token = null) => {
    if (!token) return manager.probe(url, extra);
    pendingProbes.get(token)?.abort();
    const ac = new AbortController();
    pendingProbes.set(token, ac);
    return manager.probe(url, { ...extra, signal: ac.signal }).finally(() => {
      if (pendingProbes.get(token) === ac) pendingProbes.delete(token);
    });
  },
  probeCancel: (token) => {
    const ac = pendingProbes.get(token);
    if (ac) {
      pendingProbes.delete(token);
      ac.abort();
    }
  },
  diskSpace: (dir) => manager.diskSpace(dir),
  hashFile: (id, algorithm) => manager.hashFile(id, algorithm),
  add: (input) => manager.add(input),
  addItems: (inputs) => manager.addItems(inputs),
  addMany: (urls, common) => manager.addMany(urls, common),
  addBatch: (spec, common) => manager.addBatch(spec, common),
  importText: (text, common) => manager.importText(text, common),
  start: (ids) => ids.forEach((id) => manager.start(id)),
  pause: (ids) => ids.forEach((id) => manager.pause(id)),
  pauseAll: () => manager.pauseAll(),
  redownload: (id) => manager.redownload(id),
  remove: (ids, opts) => manager.remove(ids, opts),
  removeCompleted: () => manager.removeCompleted(),
  setItem: (id, patch) => manager.setItem(id, patch),
  setItems: (ids, patch) => manager.setItems(ids, patch),
  moveItemFile: (id, target) => manager.moveItemFile(id, target),
  extractDownload: (id) => manager.extractDownload(id),
  setTempThrottle: (limitKB, durationMin) => manager.setTemporaryThrottle(limitKB, durationMin),
  throttleState: () => manager.getThrottleState(),
  stats: () => manager.getStats(),
  resetStats: () => manager.resetStats(),
  networkOnline: () => {
    scheduleReconnectRetry('network reconnect');
    return true;
  },
  queues: () => manager.queueStatus(),
  saveQueue: (q) => manager.saveQueue(q),
  deleteQueue: (id) => manager.deleteQueue(id),
  reorderQueue: (queueId, id, direction) => manager.reorderQueue(queueId, id, direction),
  startQueue: (id) => manager.startQueue(id),
  stopQueue: (id) => manager.stopQueue(id),
  finishCurrentQueueItems: (id) => manager.finishCurrentQueueItems(id),
  startNext: (id) => manager.startNext(id),
  openFile: (id) => {
    const d = manager.get(id);
    return shell.openPath(d.finalPath());
  },
  showInFolder: async (id) => {
    const d = manager.get(id);
    const fin = d.finalPath();
    const part = d.partPath();
    const p = fin && (await pathExists(fin)) ? fin : part && (await pathExists(part)) ? part : null;
    if (p) shell.showItemInFolder(p);
    else shell.openPath(d.r.dir);
  },
  copyText: (text) => clipboard.writeText(String(text)),
  readClipboardUrl: async () => extractUrls(await readClipboardText())[0] || '',
  readClipboardUrls: async () => extractUrls(await readClipboardText()),
  chooseDir: async (current) => {
    const r = await dialog.showOpenDialog(win, { defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },
  importList: async () => {
    const r = await dialog.showOpenDialog(win, {
      filters: [
        { name: 'Download lists & captures', extensions: ['txt', 'lst', 'csv', 'meta4', 'metalink', 'har', 'ef2'] },
        { name: 'All files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (r.canceled) return [];
    const file = r.filePaths[0];
    const { size } = await fsp.stat(file);
    if (size > MAX_IMPORT_BYTES) throw new Error(`That file is ${Math.ceil(size / 1048576)} MB; a URL list can be at most 16 MB`);
    return manager.importText(await fsp.readFile(file, 'utf8'));
  },
  importChecksums: async () => {
    const r = await dialog.showOpenDialog(win, {
      filters: [{ name: 'Checksum files', extensions: ['sha256', 'sha512', 'sha1', 'md5', 'txt', 'sums'] }, { name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (r.canceled) return { matched: 0 };
    return manager.applyChecksumSidecar(await fsp.readFile(r.filePaths[0], 'utf8'));
  },
  exportList: async (ids) => {
    const r = await dialog.showSaveDialog(win, {
      defaultPath: 'downloads.txt',
      filters: [
        { name: 'URL list (.txt)', extensions: ['txt'] },
        { name: 'CSV history (.csv)', extensions: ['csv'] },
        { name: 'JSON history (.json)', extensions: ['json'] },
      ],
    });
    if (r.canceled) return false;
    const ext = path.extname(r.filePath).toLowerCase();
    const content = ext === '.csv' ? manager.exportHistoryCsv(ids) : ext === '.json' ? manager.exportHistoryJson(ids) : manager.exportText(ids);
    await fsp.writeFile(r.filePath, content);
    return true;
  },
  exportBackup: async () => {
    const r = await dialog.showSaveDialog(win, { defaultPath: 'rea-dm-backup.json', filters: [{ name: 'Rea DM Backup (.json)', extensions: ['json'] }] });
    if (r.canceled) return { saved: false };
    await fsp.writeFile(r.filePath, JSON.stringify(manager.exportBackup(), null, 2));
    return { saved: true };
  },
  importBackup: async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Rea DM Backup (.json)', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled) return { imported: false };
    const parsed = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf8'));
    manager.importBackup(parsed);
    return { imported: true };
  },
  applyBandwidthProfile: (profileId) => manager.applyBandwidthProfile(profileId),
  powerAction: (action) => powerAction(action),
  quit: () => quit(),
  extensionDir: () => extensionDir(),
  openExtensionDir: () => shell.openPath(extensionDir()),
  copyExtensionDir: () => {
    const dir = extensionDir();
    clipboard.writeText(dir);
    return dir;
  },
  exportSiteProfiles: async () => {
    const r = await dialog.showSaveDialog(win, { defaultPath: 'rea-site-profiles.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (r.canceled) return { saved: false };
    const data = manager.exportSiteProfiles();
    await fsp.writeFile(r.filePath, JSON.stringify(data, null, 2));
    return { saved: true, count: data.profiles.length };
  },
  importSiteProfiles: async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled) return { imported: false };
    const raw = await fsp.readFile(r.filePaths[0], 'utf8');
    const parsed = JSON.parse(raw);
    const res = manager.importSiteProfiles(parsed);
    return { imported: true, count: res.count };
  },
  browserFallback: (id) => manager.requestBrowserFallback(id),
  refreshBatch: (sourcePage) => manager.requestBatchRefresh(sourcePage),
  mediaInfo: (input) => manager.mediaInfo(input),
  addMedia: (input) => manager.addMedia(input),
  addMediaMany: (inputs) => manager.addMediaMany(inputs),
  toolsStatus: () => tools.status(),
  installTool: (name) => tools.install(name),
  updateYtdlp: () => tools.updateYtdlp(),
  nativeHostStatus: () => getNativeHostStatus(app.getPath('userData')),
  installNativeHost: (extensionIds) =>
    installNativeHost({
      dataDir: app.getPath('userData'),
      execPath: process.execPath,
      extensionIds: Array.isArray(extensionIds) ? extensionIds : [],
    }),
  openUrl: (url) => /^https?:/.test(url) && shell.openExternal(url),
};

// Optional Chromium network stack (HTTP/3 QUIC + browser TLS fingerprint) via electron.net.
function createChromiumNetTransport() {
  if (!electronNet || typeof electronNet.request !== 'function') return null;
  return (u, opts, extraHeaders, redirects, trail) =>
    new Promise((resolve, reject) => {
      const req = electronNet.request({
        method: opts.method || 'GET',
        url: u.toString(),
        redirect: 'manual',
      });
      const headers = buildHeaders(opts, extraHeaders);
      for (const [k, v] of Object.entries(headers)) {
        if (v != null && v !== '') {
          try {
            req.setHeader(k, String(v));
          } catch {} // Chromium restricts a few forbidden headers; ignore safely
        }
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          req.abort();
          reject(new Error('Connection timed out'));
        }
      }, opts.timeout || 30000);
      timer.unref?.();
      if (opts.signal) {
        if (opts.signal.aborted) {
          clearTimeout(timer);
          req.abort();
          return reject(new Error('aborted'));
        }
        const onAbort = () => req.abort();
        opts.signal.addEventListener('abort', onAbort, { once: true });
        req.once('close', () => opts.signal.removeEventListener('abort', onAbort));
      }
      req.on('redirect', (statusCode, _method, redirectUrl) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        req.abort();
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        const nextUrl = new URL(redirectUrl, u);
        const crossOrigin = nextUrl.origin !== u.origin;
        const nextOpts = crossOrigin ? { ...opts, auth: null, authorization: '', cookies: '', extraHeaders: null } : opts;
        const nextExtra = crossOrigin
          ? Object.fromEntries(Object.entries(extraHeaders || {}).filter(([k]) => !/^(authorization|cookie|sec-fetch-site)$/i.test(k)))
          : extraHeaders;
        const { request } = require('../core/http');
        resolve(request(nextUrl.toString(), nextOpts, nextExtra, redirects - 1, [...trail, { url: u.toString(), status: statusCode }]));
      });
      req.on('response', (res) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        res.complete = false;
        res.once('end', () => (res.complete = true));
        resolve({ res, url: u.toString(), req, httpVersion: '3.0', redirectChain: trail });
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      req.end();
    });
}

ipcMain.handle('rdm:call', async (e, method, ...args) => {
  if (e.senderFrame?.url !== RENDERER_URL) throw new Error('Forbidden IPC sender');
  if (!Object.hasOwn(api, method)) throw new Error(`Unknown method ${method}`);
  return api[method](...args);
});

// ---------- startup ----------

app.whenReady().then(() => {
  startHeartbeat();
  tools = new MediaTools(path.join(app.getPath('userData'), 'tools'));
  tools.on('progress', (p) => emit('tools-progress', p));
  manager = new Manager({
    tools,
    dataDir: app.getPath('userData'),
    downloadDir: path.join(app.getPath('downloads'), 'Rea'),
    vault: makeVault(),
  });
  log.info(`Starting ${APP_NAME} ${app.getVersion()} (Electron ${process.versions.electron}, ${process.platform}-${process.arch})`);
  manager.on('save-error', (err) => {
    log.error(`Could not save the download list: ${err.message}`);
    emit('toast', { kind: 'error', text: `Could not save the download list: ${err.message}` });
  });
  app.on('render-process-gone', (_e, _wc, d) => log.error(`Window process gone: ${d.reason} (exit code ${d.exitCode})`));
  app.on('child-process-gone', (_e, d) => log.error(`${d.type} process gone: ${d.reason} (exit code ${d.exitCode})`));
  manager.load();
  const netTransport = createChromiumNetTransport();
  if (netTransport) configureHttp({ customTransport: netTransport, preferChromiumNet: !!manager.settings.preferChromiumNet });
  syncPortableExtension();
  syncHostResolver();
  syncLoginItem();

  for (const ev of ['item', 'items', 'added', 'added-many', 'removed', 'removed-many', 'queues', 'settings', 'throttle', 'checksum', 'extracted']) {
    manager.on(ev, (payload) => emit(ev, payload));
  }
  let lastTrayTip = '';
  manager.on('progress', (list) => {
    const active = list.length > 0;
    const total = list.reduce((n, v) => n + v.speed, 0);
    trayStats = { active: list.length, speed: total };
    if (active !== trayActive) {
      trayActive = active;
      tray?.setImage(trayIcon(active));
      updateTrayMenu();
      syncPowerBlocker();
    }
    const nextTip = active ? `${APP_NAME}\n${list.length} active · ${(total / 1048576).toFixed(2)} MB/s` : APP_NAME;
    if (nextTip !== lastTrayTip) {
      lastTrayTip = nextTip;
      tray?.setToolTip(nextTip);
    }
    updateTaskbarProgress(list);
    if (isWindowShown()) {
      // Send compact progress deltas over IPC instead of cloning full 30-field records every second.
      const deltas = list.map((v) => ({
        id: v.id,
        status: v.status,
        phase: v.phase,
        size: v.size,
        downloaded: v.downloaded,
        speed: v.speed,
        activeConnections: v.activeConnections,
        retry: v.retry,
        segments: v.segments,
      }));
      emit('progress', deltas);
    } else progressSkipped = true;
    if (Date.now() - lastQueueProgressAt > 5000) {
      lastQueueProgressAt = Date.now();
      emit('queues', manager.queueStatus());
    }
  });
  manager.on('item', (v) => {
    syncPowerBlocker();
    if (v.status !== 'downloading' && v.status !== 'connecting' && !manager.hasActive()) {
      if (win && !win.isDestroyed()) win.setProgressBar(-1);
      if (trayActive) {
        trayActive = false;
        trayStats = { active: 0, speed: 0 };
        tray?.setImage(trayIcon(false));
        tray?.setToolTip(APP_NAME);
        updateTrayMenu();
      }
    }
  });
  manager.on('completed', (v) => {
    emit('completed', v);
    if (manager.settings.showCompleteNotice && Notification.isSupported()) {
      const n = new Notification({
        title: 'Download complete',
        body: `${v.filename} — click to open`,
        icon: appIcon(),
        actions: process.platform === 'darwin' ? [{ type: 'button', text: 'Show in folder' }] : undefined,
      });
      n.on('click', () => api.openFile(v.id));
      n.on('action', () => api.showInFolder(v.id));
      n.show();
    }
  });
  manager.on('queue-done', (q) => {
    if (q.onDone === 'exit') return quit();
    if (q.onDone === 'shutdown' || q.onDone === 'sleep') {
      showWindow();
      emit('power-countdown', { action: q.onDone, queue: q.name });
    }
  });

  createWindow();
  if (manager.recovered.length) {
    const text = manager.recovered
      .map((r) =>
        r.skippedRecords
          ? `${r.skippedRecords} unreadable entries in ${r.file} were skipped`
          : `${r.file} was damaged${r.restoredFromBackup ? '; restored from the last backup' : ''}${r.keptAs ? ` (damaged copy kept: ${path.basename(r.keptAs)})` : ''}`
      )
      .join('. ');
    win.webContents.once('did-finish-load', () => emit('toast', { kind: 'error', text }));
  }
  buildTray();
  startCapture();
  startClipboardMonitor();
  // Say it in the app too: a console line is invisible to someone who installed it.
  const clipHint = manager.settings.clipboardMonitor && clipText.missingHelperHint();
  if (clipHint) win.webContents.once('did-finish-load', () => emit('toast', { kind: 'error', text: `Clipboard monitor is off. ${clipHint}.`, duration: 20000 }));
  if (process.env.RDM_SMOKE_MS) runSmokeCheck(Number(process.env.RDM_SMOKE_MS) || 8000);
});

// CI smoke test: load the window, keep running for a while, then exit 0 only if
// the page loaded and the main process never stalled.
function runSmokeCheck(ms) {
  let loaded = false;
  win.webContents.once('did-finish-load', () => (loaded = true));
  setTimeout(() => {
    const ok = loaded && longestStall < STALL_MS;
    log.info(`smoke: loaded=${loaded} longestStall=${longestStall}ms -> ${ok ? 'ok' : 'FAILED'}`);
    shuttingDown = true;
    manager
      .shutdown()
      .then(() => log.flush())
      .finally(() => app.exit(ok ? 0 : 1));
  }, ms);
}

// Keep running in the tray when the window closes.
app.on('window-all-closed', () => {});

let shuttingDown = false;
app.on('before-quit', (e) => {
  quitting = true;
  stopClipboardMonitor();
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (sleepBlockerId != null && powerSaveBlocker.isStarted(sleepBlockerId)) {
    powerSaveBlocker.stop(sleepBlockerId);
    sleepBlockerId = null;
  }
  closeCaptureServer();
  if (shuttingDown || !manager) return;
  e.preventDefault();
  shuttingDown = true;
  manager
    .shutdown()
    .then(() => log.flush())
    .finally(() => app.exit(0));
});
