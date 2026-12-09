'use strict';

// Electron's clipboard reads are synchronous, and on some Linux X11 setups
// (seen with Electron 45 on ARM64 + NVIDIA) they never return, freezing the
// whole main process. On Linux the text is therefore read by a helper command
// that runs in its own process and is killed after a timeout.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { clipboard } = require('electron');
const { ClipboardWatch } = require('./clipboard-watch');

const READ_TIMEOUT_MS = 1500;
const MAX_BYTES = 1024 * 1024;
const LOOKUP_AGAIN_MS = 30000; // notice a helper installed while the app runs
const MAX_BACKOFF_MS = 8000;

const READERS = [
  { env: 'WAYLAND_DISPLAY', bin: 'wl-paste', args: ['--no-newline', '--type', 'text/plain'] },
  { env: 'DISPLAY', bin: 'xclip', args: ['-o', '-selection', 'clipboard'] },
  { env: 'DISPLAY', bin: 'xsel', args: ['--clipboard', '--output'] },
];

function onPath(bin) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {} // not in this PATH entry
  }
  return null;
}

let reader; // undefined: not looked up yet, null: none available
let lookedUpAt = 0;
let timeouts = 0; // consecutive reads the helper did not finish in time
function findReader() {
  if (reader || (reader === null && Date.now() - lookedUpAt < LOOKUP_AGAIN_MS)) return reader;
  lookedUpAt = Date.now();
  reader = null;
  for (const r of READERS) {
    if (!process.env[r.env]) continue;
    const file = onPath(r.bin);
    if (file) {
      reader = { bin: r.bin, file, args: r.args };
      break;
    }
  }
  return reader;
}

/** How long to wait before the next read: grows while the helper keeps hanging. */
function backoffMs() {
  return timeouts ? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** timeouts) : 0;
}

/** True when clipboard text can be read without risking a frozen main process. */
function canRead() {
  return process.platform !== 'linux' || !!findReader();
}

// Electron 45 may return these as promises; accept either form.
async function readElectron() {
  if (typeof clipboard.has === 'function') {
    if (!(await Promise.resolve(clipboard.has('text/plain')))) return null;
  } else if (!clipboard.availableFormats().includes('text/plain')) {
    return null;
  }
  const text = await Promise.resolve(clipboard.readText());
  return typeof text === 'string' ? text : null;
}

/**
 * Clipboard text, or null when it cannot be read (no text on the clipboard,
 * no helper installed on Linux, or the helper timed out).
 */
function readText() {
  if (process.platform !== 'linux') return readElectron();
  const r = findReader();
  if (!r) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(r.file, r.args, { timeout: READ_TIMEOUT_MS, maxBuffer: MAX_BYTES, encoding: 'utf8' }, (err, out) => {
      // An empty or non-text clipboard also exits non-zero; only a hang counts against the helper.
      if (err?.killed) timeouts++;
      else timeouts = 0;
      if (err?.code === 'ENOENT') reader = undefined; // uninstalled: look again
      resolve(err ? null : out);
    });
  });
}

/** What to install to turn the clipboard monitor on, or null when nothing is missing. */
function missingHelperHint() {
  if (canRead()) return null;
  if (process.env.WAYLAND_DISPLAY) return 'Install wl-clipboard to watch the clipboard (for example: sudo apt install wl-clipboard)';
  if (process.env.DISPLAY) return 'Install xclip to watch the clipboard (for example: sudo apt install xclip)';
  return 'The clipboard cannot be read: no graphical session was found';
}

let watch = null;
/**
 * False only when the clipboard is known not to have changed since the last call,
 * so the monitor can skip starting a reader. Always true where changes cannot be
 * watched (X11, GNOME Wayland, Windows, macOS).
 */
function changed() {
  if (process.platform !== 'linux') return true;
  const r = findReader();
  if (r?.bin !== 'wl-paste') return true;
  if (!watch || watch.file !== r.file) {
    watch?.stop();
    watch = new ClipboardWatch(r.file, ['--watch', 'echo']);
    watch.start();
  }
  return watch.changed();
}

function stopWatch() {
  watch?.stop();
  watch = null;
}

module.exports = { readText, canRead, backoffMs, missingHelperHint, changed, stopWatch };
