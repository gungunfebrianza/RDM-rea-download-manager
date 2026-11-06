'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, clipboard, Notification } = require('electron');
const { Manager } = require('../core/manager');
const { MediaTools } = require('../core/media');
const { extractUrls, extOf } = require('../core/rules');
const { filenameFromUrl } = require('../core/http');
const { startCaptureServer } = require('./capture-server');
const { appIcon, trayIcon } = require('./icon');

const APP_NAME = 'Rea Download Manager';
let win = null;
let tray = null;
let manager = null;
let quitting = false;
let captureServer = null;
let tools = null;

// Packaged builds ship the extension next to app.asar, where Chrome can load it.
const extensionDir = () =>
  app.isPackaged ? path.join(process.resourcesPath, 'extension') : path.join(app.getAppPath(), 'extension');

// Portable / development mode: keep settings and the list in a chosen folder.
if (process.env.REA_DM_DATA) app.setPath('userData', path.resolve(process.env.REA_DM_DATA));
// The portable .exe keeps its list, settings and tools next to itself.
else if (process.env.PORTABLE_EXECUTABLE_DIR) app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'Rea DM Data'));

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

function emit(name, payload) {
  if (win && !win.isDestroyed()) win.webContents.send('rdm:event', name, payload);
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 720,
    minWidth: 820,
    minHeight: 480,
    title: APP_NAME,
    icon: appIcon(),
    backgroundColor: '#14161b',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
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
  win.on('closed', () => (win = null));
  // Links clicked inside the UI open in the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function buildTray() {
  tray = new Tray(trayIcon(false));
  tray.setToolTip(APP_NAME);
  const menu = () =>
    Menu.buildFromTemplate([
      { label: 'Open ' + APP_NAME, click: showWindow },
      { label: 'Add URL…', click: () => (showWindow(), emit('menu', 'add')) },
      { type: 'separator' },
      {
        label: 'Speed limiter',
        type: 'checkbox',
        checked: manager.settings.speedLimiterOn,
        click: (item) => manager.updateSettings({ speedLimiterOn: item.checked }),
      },
      { label: 'Stop all downloads', click: () => manager.pauseAll() },
      { type: 'separator' },
      { label: 'Exit', click: quit },
    ]);
  tray.setContextMenu(menu());
  manager.on('settings', () => tray.setContextMenu(menu()));
  tray.on('click', showWindow);
}

function quit() {
  quitting = true;
  app.quit();
}

// ---------- clipboard monitor ----------

function startClipboardMonitor() {
  let last = clipboard.readText();
  setInterval(() => {
    const text = clipboard.readText();
    if (text === last) return;
    last = text;
    if (!manager.settings.clipboardMonitor || text.length > 4096) return;
    const exts = new Set(manager.settings.captureExts);
    const url = extractUrls(text).find((u) => exts.has(extOf(filenameFromUrl(u) || '')));
    if (url) {
      showWindow();
      emit('capture', { url, source: 'clipboard' });
    }
  }, 1000);
}

// ---------- browser capture ----------

let captureState = { port: 0, ok: false, error: null };

function setCaptureState(state) {
  captureState = state;
  emit('capture-status', state);
}

function startCapture() {
  if (captureServer) captureServer.close();
  const port = manager.settings.serverPort;
  captureState = { port, ok: false, error: null };
  captureServer = startCaptureServer(
    port,
    {
      ping: () => ({ app: 'rea-dm', version: app.getVersion(), capture: manager.settings }),
      add: async (item) => {
        if (!item.url) throw new Error('url required');
        if (manager.settings.showAddDialog) {
          showWindow();
          emit('capture', { ...item, source: 'browser' });
          return { ok: true, dialog: true };
        }
        return { ok: true, item: manager.add({ ...item, start: 'now' }) };
      },
      // A video or stream found by the extension. Plain files go through the normal
      // file-info dialog; pages and HLS/DASH manifests go to yt-dlp.
      media: async (p) => {
        const url = p.kind === 'file' ? p.mediaUrl : p.mediaUrl || p.pageUrl;
        if (!url || !/^https?:/i.test(url)) throw new Error('http(s) url required');
        showWindow();
        if (p.kind === 'file') {
          emit('capture', { url, referer: p.referer, cookies: p.cookies, userAgent: p.userAgent, source: 'browser' });
        } else {
          emit('media', {
            url,
            pageUrl: p.pageUrl || '',
            title: p.title || '',
            kind: p.kind || 'page',
            referer: p.referer || p.pageUrl || '',
            userAgent: p.userAgent || '',
            cookieList: Array.isArray(p.cookieList) ? p.cookieList.slice(0, 300) : null,
          });
        }
        return { ok: true };
      },
      links: async (payload) => {
        showWindow();
        emit('links', payload);
        return { ok: true };
      },
    },
    (err) =>
      setCaptureState({
        port,
        ok: false,
        error: err.code === 'EADDRINUSE' ? `port ${port} is already used by another program` : err.message,
      })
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
  manager.flush();
  execFile(cmd[0], cmd[1], (err) => err && emit('toast', { kind: 'error', text: `${action} failed: ${err.message}` }));
}

// ---------- IPC ----------

const api = {
  list: () => manager.list(),
  settings: () => manager.settings,
  captureStatus: () => captureState,
  updateSettings: (patch) => {
    const before = manager.settings.serverPort;
    const s = manager.updateSettings(patch);
    if ('launchOnStartup' in patch) {
      app.setLoginItemSettings({ openAtLogin: !!patch.launchOnStartup, args: ['--hidden'] });
    }
    if (s.serverPort !== before) startCapture();
    return s;
  },
  probe: (url, extra) => manager.probe(url, extra),
  add: (input) => manager.add(input),
  addMany: (urls, common) => manager.addMany(urls, common),
  addBatch: (spec, common) => manager.addBatch(spec, common),
  start: (ids) => ids.forEach((id) => manager.start(id)),
  pause: (ids) => ids.forEach((id) => manager.pause(id)),
  pauseAll: () => manager.pauseAll(),
  redownload: (id) => manager.redownload(id),
  remove: (ids, opts) => manager.remove(ids, opts),
  removeCompleted: () => manager.removeCompleted(),
  setItem: (id, patch) => manager.setItem(id, patch),
  queues: () => manager.queueStatus(),
  saveQueue: (q) => manager.saveQueue(q),
  deleteQueue: (id) => manager.deleteQueue(id),
  startQueue: (id) => manager.startQueue(id),
  stopQueue: (id) => manager.stopQueue(id),
  openFile: (id) => {
    const d = manager.get(id);
    return shell.openPath(d.finalPath());
  },
  showInFolder: (id) => {
    const d = manager.get(id);
    const p = fs.existsSync(d.finalPath()) ? d.finalPath() : d.partPath();
    if (fs.existsSync(p)) shell.showItemInFolder(p);
    else shell.openPath(d.r.dir);
  },
  copyText: (text) => clipboard.writeText(String(text)),
  readClipboardUrl: () => extractUrls(clipboard.readText())[0] || '',
  chooseDir: async (current) => {
    const r = await dialog.showOpenDialog(win, { defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  },
  importList: async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Text', extensions: ['txt', 'lst', 'csv'] }], properties: ['openFile'] });
    if (r.canceled) return [];
    return manager.importText(fs.readFileSync(r.filePaths[0], 'utf8'));
  },
  exportList: async (ids) => {
    const r = await dialog.showSaveDialog(win, { defaultPath: 'downloads.txt', filters: [{ name: 'Text', extensions: ['txt'] }] });
    if (r.canceled) return false;
    fs.writeFileSync(r.filePath, manager.exportText(ids));
    return true;
  },
  powerAction: (action) => powerAction(action),
  quit: () => quit(),
  extensionDir: () => extensionDir(),
  openExtensionDir: () => shell.openPath(extensionDir()),
  mediaInfo: (input) => manager.mediaInfo(input),
  addMedia: (input) => manager.addMedia(input),
  toolsStatus: () => tools.status(),
  installTool: (name) => tools.install(name),
  updateYtdlp: () => tools.updateYtdlp(),
  openUrl: (url) => /^https?:/.test(url) && shell.openExternal(url),
};

ipcMain.handle('rdm:call', async (_e, method, ...args) => {
  if (!Object.hasOwn(api, method)) throw new Error(`Unknown method ${method}`);
  return api[method](...args);
});

// ---------- startup ----------

app.whenReady().then(() => {
  tools = new MediaTools(path.join(app.getPath('userData'), 'tools'));
  tools.on('progress', (p) => emit('tools-progress', p));
  manager = new Manager({
    tools,
    dataDir: app.getPath('userData'),
    downloadDir: path.join(app.getPath('downloads'), 'Rea'),
  });
  manager.load();

  for (const ev of ['item', 'added', 'removed', 'progress', 'queues', 'settings']) {
    manager.on(ev, (payload) => emit(ev, payload));
  }
  manager.on('progress', (list) => {
    tray?.setImage(trayIcon(list.length > 0));
    const total = list.reduce((n, v) => n + v.speed, 0);
    tray?.setToolTip(`${APP_NAME}\n${list.length} active · ${(total / 1048576).toFixed(2)} MB/s`);
    if (win) {
      const sized = list.filter((v) => v.size > 0);
      const frac = sized.length ? sized.reduce((n, v) => n + v.downloaded, 0) / sized.reduce((n, v) => n + v.size, 0) : -1;
      win.setProgressBar(list.length ? (frac >= 0 ? frac : 2) : -1);
    }
  });
  manager.on('item', (v) => {
    if (v.status !== 'downloading' && v.status !== 'connecting' && ![...manager.items.values()].some((d) => d.running)) {
      win?.setProgressBar(-1);
      tray?.setImage(trayIcon(false));
    }
  });
  manager.on('completed', (v) => {
    emit('completed', v);
    if (manager.settings.showCompleteNotice && Notification.isSupported()) {
      const n = new Notification({ title: 'Download complete', body: v.filename, icon: appIcon() });
      n.on('click', () => (showWindow(), emit('select', v.id)));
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
  buildTray();
  startCapture();
  startClipboardMonitor();
});

// Keep running in the tray when the window closes.
app.on('window-all-closed', () => {});

let shuttingDown = false;
app.on('before-quit', (e) => {
  quitting = true;
  if (shuttingDown || !manager) return;
  e.preventDefault();
  shuttingDown = true;
  manager.shutdown().finally(() => app.exit(0));
});
