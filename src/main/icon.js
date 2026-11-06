'use strict';

const { nativeImage } = require('electron');

// Draws the app mark (a down arrow on a rounded tile) so no binary assets are needed.
function drawIcon(size, { r = 0x2f, g = 0x80, b = 0xed, badge = null } = {}) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size / 32;
  const radius = 7 * s;
  const inTile = (x, y) => {
    const cx = Math.min(Math.max(x, radius), size - radius);
    const cy = Math.min(Math.max(y, radius), size - radius);
    return (x - cx) ** 2 + (y - cy) ** 2 <= radius * radius;
  };
  const inArrow = (x, y) => {
    const u = x / s;
    const v = y / s;
    const shaft = u >= 13 && u <= 19 && v >= 6 && v <= 16;
    const head = v >= 15 && v <= 23 && Math.abs(u - 16) <= 23 - v;
    const bar = u >= 8 && u <= 24 && v >= 25 && v <= 27;
    return shaft || head || bar;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const px = x + 0.5;
      const py = y + 0.5;
      if (!inTile(px, py)) continue;
      let c = inArrow(px, py) ? [255, 255, 255] : [r, g, b];
      if (badge && (px / s - 26) ** 2 + (py / s - 6) ** 2 <= 30) c = badge;
      buf[i] = c[2];
      buf[i + 1] = c[1];
      buf[i + 2] = c[0];
      buf[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

// The tray icon is set every second during a download: draw each image once.
const cache = new Map();
function cached(key, draw) {
  if (!cache.has(key)) cache.set(key, draw());
  return cache.get(key);
}

function appIcon() {
  return cached('app', () => drawIcon(256));
}

function trayIcon(active) {
  return cached(active ? 'active' : 'idle', () => drawIcon(32, active ? { badge: [0x3d, 0xd6, 0x8c] } : {}));
}

module.exports = { appIcon, trayIcon };
