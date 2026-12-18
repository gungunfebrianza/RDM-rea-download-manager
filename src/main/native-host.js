'use strict';

// Lightweight Native Messaging host manifest installer & helper for silent browser->app launch.
// Lets Chromium/Firefox extensions wake Rea DM in the background without opening a rea-dm:// tab.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const HOST_NAME = 'dev.rea.downloadmanager';

function hostLauncherScript(execPath) {
  if (process.platform === 'win32') {
    const escaped = String(execPath).replace(/"/g, '""');
    return `@echo off\r\nstart "" "${escaped}" --background\r\n`;
  }
  const escaped = String(execPath).replace(/'/g, "'\\''");
  return `#!/bin/sh\nnohup '${escaped}' --background >/dev/null 2>&1 &\n`;
}

function buildManifest({ hostPath, extensionIds = [], browser = 'chromium' }) {
  const base = {
    name: HOST_NAME,
    description: 'Rea Download Manager native messaging launcher',
    path: hostPath,
    type: 'stdio',
  };
  if (browser === 'firefox') {
    return { ...base, allowed_extensions: ['rea-dm@rea-download-manager.dev'] };
  }
  const origins = (extensionIds || [])
    .map((id) => String(id || '').trim())
    .filter((id) => /^[a-p]{32}$/.test(id))
    .map((id) => `chrome-extension://${id}/`);
  return { ...base, allowed_origins: origins };
}

function manifestDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return { chromium: [], firefox: [] }; // Windows registers manifest path via HKCU registry
  }
  if (process.platform === 'darwin') {
    return {
      chromium: [
        path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
        path.join(home, 'Library/Application Support/Microsoft Edge/NativeMessagingHosts'),
        path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
      ],
      firefox: [path.join(home, 'Library/Application Support/Mozilla/NativeMessagingHosts')],
    };
  }
  return {
    chromium: [
      path.join(home, '.config/google-chrome/NativeMessagingHosts'),
      path.join(home, '.config/chromium/NativeMessagingHosts'),
      path.join(home, '.config/microsoft-edge/NativeMessagingHosts'),
      path.join(home, '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    ],
    firefox: [path.join(home, '.mozilla/native-messaging-hosts')],
  };
}

function regAdd(key, value) {
  return new Promise((resolve) => {
    execFile('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { windowsHide: true, timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

async function installNativeHost({ dataDir, execPath, extensionIds = [] }) {
  const dir = path.join(dataDir, 'native-host');
  await fsp.mkdir(dir, { recursive: true });
  const launcher = path.join(dir, process.platform === 'win32' ? 'rea-dm-host.cmd' : 'rea-dm-host.sh');
  await fsp.writeFile(launcher, hostLauncherScript(execPath), 'utf8');
  if (process.platform !== 'win32') await fsp.chmod(launcher, 0o755);

  const chromeManifestPath = path.join(dir, `${HOST_NAME}.chrome.json`);
  const firefoxManifestPath = path.join(dir, `${HOST_NAME}.firefox.json`);
  const chromeJson = JSON.stringify(buildManifest({ hostPath: launcher, extensionIds, browser: 'chromium' }), null, 2);
  const firefoxJson = JSON.stringify(buildManifest({ hostPath: launcher, extensionIds, browser: 'firefox' }), null, 2);
  await fsp.writeFile(chromeManifestPath, chromeJson, 'utf8');
  await fsp.writeFile(firefoxManifestPath, firefoxJson, 'utf8');

  const registered = [];
  if (process.platform === 'win32') {
    const keys = [
      [`HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`, chromeManifestPath],
      [`HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`, chromeManifestPath],
      [`HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`, firefoxManifestPath],
    ];
    for (const [key, file] of keys) {
      if (await regAdd(key, file)) registered.push(key);
    }
  } else {
    const dirs = manifestDirs();
    for (const d of dirs.chromium) {
      try {
        await fsp.mkdir(d, { recursive: true });
        await fsp.writeFile(path.join(d, `${HOST_NAME}.json`), chromeJson, 'utf8');
        registered.push(path.join(d, `${HOST_NAME}.json`));
      } catch {} // browser profile dir may not exist or be writable
    }
    for (const d of dirs.firefox) {
      try {
        await fsp.mkdir(d, { recursive: true });
        await fsp.writeFile(path.join(d, `${HOST_NAME}.json`), firefoxJson, 'utf8');
        registered.push(path.join(d, `${HOST_NAME}.json`));
      } catch {} // firefox profile dir may not exist
    }
  }
  return { ok: true, hostName: HOST_NAME, launcher, registered };
}

function getNativeHostStatus(dataDir) {
  const dir = path.join(dataDir, 'native-host');
  const launcher = path.join(dir, process.platform === 'win32' ? 'rea-dm-host.cmd' : 'rea-dm-host.sh');
  return { hostName: HOST_NAME, installed: fs.existsSync(launcher), launcher };
}

module.exports = { HOST_NAME, buildManifest, installNativeHost, getNativeHostStatus };
