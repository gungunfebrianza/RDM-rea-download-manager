'use strict';

// Clipboard change detection, so the monitor starts a reader process only after
// the clipboard actually changed instead of once a second.
//
// `wl-paste --watch CMD` runs CMD on every clipboard change. It needs the
// wlroots data-control protocol (sway, Hyprland, KDE Plasma 6). GNOME does not
// offer it: there wl-paste exits at once and every poll reads, as before.
// X11 has no such helper, so X11 keeps polling.

const { spawn } = require('node:child_process');

class ClipboardWatch {
  constructor(file, args) {
    this.file = file;
    this.args = args;
    this.child = null;
    this.dead = false; // exited or failed to start: changes cannot be watched
    this.dirty = true; // the first poll always reads
  }

  start() {
    if (this.child || this.dead) return;
    let child;
    try {
      child = spawn(this.file, this.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      this.dead = true;
      return;
    }
    this.child = child;
    child.stdout.on('data', () => (this.dirty = true));
    const gone = () => {
      if (this.child !== child) return;
      this.child = null;
      this.dead = true;
      this.dirty = true;
    };
    child.on('error', gone); // ENOENT and friends: fall back to polling
    child.on('exit', gone);
  }

  /** True when the clipboard may have changed since the last call. */
  changed() {
    if (!this.child) return true;
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.dirty = true;
    if (child) child.kill();
  }
}

module.exports = { ClipboardWatch };
