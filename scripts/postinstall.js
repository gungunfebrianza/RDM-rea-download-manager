'use strict';

// Runs after npm install / npm ci.
//
// 1. Electron 45 no longer downloads its app binary on install, so a fresh clone
//    could not `npm start`. Fetch it here (a no-op when it is already there).
//    Set ELECTRON_SKIP_BINARY_DOWNLOAD=1 to skip, e.g. for test-only CI jobs.
// 2. On Linux, point out the two setup steps the app cannot do by itself.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const skip = /^(1|true)$/i.test(process.env.ELECTRON_SKIP_BINARY_DOWNLOAD || '');
let electronDir;
try {
  electronDir = path.dirname(require.resolve('electron/package.json'));
} catch {
  // Installed without dev dependencies (npm ci --omit=dev): nothing to fetch.
  process.exit(0);
}

if (skip) {
  console.log('postinstall: ELECTRON_SKIP_BINARY_DOWNLOAD is set, not fetching the Electron binary');
} else {
  const r = spawnSync(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('postinstall: could not fetch the Electron binary; run `npx install-electron` to retry');
    process.exit(r.status || 1);
  }
}

if (process.platform === 'linux') {
  const notes = [];

  // Ubuntu 23.10+ blocks unprivileged user namespaces, so Chromium falls back to
  // its setuid sandbox helper, which must be owned by root with mode 4755.
  const sandbox = path.join(electronDir, 'dist', 'chrome-sandbox');
  const restricted = readFirstLine('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1';
  if (restricted && fs.existsSync(sandbox)) {
    const st = fs.statSync(sandbox);
    if (st.uid !== 0 || (st.mode & 0o4777) !== 0o4755) {
      notes.push(
        'Electron will refuse to start until its sandbox helper is set up (needs sudo, once per install):',
        `  sudo chown root:root ${sandbox}`,
        `  sudo chmod 4755 ${sandbox}`
      );
    }
  }

  const helper = process.env.WAYLAND_DISPLAY ? 'wl-paste' : 'xclip';
  if ((process.env.WAYLAND_DISPLAY || process.env.DISPLAY) && !onPath(helper) && !onPath('xsel')) {
    notes.push(`The clipboard monitor needs ${helper === 'wl-paste' ? 'wl-clipboard' : 'xclip'}: sudo apt install ${helper === 'wl-paste' ? 'wl-clipboard' : 'xclip'}`);
  }

  if (notes.length) console.log(`\nLinux setup:\n${notes.map((n) => `  ${n}`).join('\n')}\n`);
}

function readFirstLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n')[0].trim();
  } catch {
    return null; // not Ubuntu's AppArmor knob: no restriction to report
  }
}

function onPath(bin) {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
