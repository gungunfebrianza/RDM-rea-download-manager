'use strict';

// Browser extension builds.
//   node scripts/build-extension.js icons    redraw extension/icons/*.png
//   node scripts/build-extension.js firefox  dist/extension-firefox (load in about:debugging)
//   node scripts/build-extension.js          both
// The Chrome build is the extension/ folder itself.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'extension');

// ---------- icons: the app mark (down arrow on a rounded tile), no binary sources ----------

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function drawMark(size) {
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
    return (u >= 13 && u <= 19 && v >= 6 && v <= 16) || (v >= 15 && v <= 23 && Math.abs(u - 16) <= 23 - v) || (u >= 8 && u <= 24 && v >= 25 && v <= 27);
  };
  const buf = Buffer.alloc(size * size * 4);
  const N = 4; // 4x4 supersampling for smooth edges at 16 px
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let tile = 0;
      let white = 0;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const px = x + (i + 0.5) / N;
          const py = y + (j + 0.5) / N;
          if (!inTile(px, py)) continue;
          tile++;
          if (inArrow(px, py)) white++;
        }
      }
      const o = (y * size + x) * 4;
      if (!tile) continue;
      const w = white / tile;
      buf[o] = Math.round(0x2f + (255 - 0x2f) * w);
      buf[o + 1] = Math.round(0x80 + (255 - 0x80) * w);
      buf[o + 2] = Math.round(0xed + (255 - 0xed) * w);
      buf[o + 3] = Math.round((255 * tile) / (N * N));
    }
  }
  return buf;
}

function icons() {
  const dir = path.join(SRC, 'icons');
  fs.mkdirSync(dir, { recursive: true });
  for (const size of [16, 32, 48, 128]) fs.writeFileSync(path.join(dir, `${size}.png`), png(size, drawMark(size)));
  console.log(`icons: ${dir}`);
}

// ---------- Firefox ----------

function firefox() {
  const out = path.join(ROOT, 'dist', 'extension-firefox');
  fs.rmSync(out, { recursive: true, force: true });
  fs.cpSync(SRC, out, { recursive: true });
  const m = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  // Firefox runs MV3 background code as an event page, not a service worker.
  m.background = { scripts: ['background.js'] };
  delete m.minimum_chrome_version;
  m.browser_specific_settings = { gecko: { id: 'rea-dm@rea-download-manager.dev', strict_min_version: '128.0' } };
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  console.log(`firefox: ${out}`);
}

const { PROTOCOL, ERR } = require('../src/shared/bridge-contract');

function verifyContract() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
  if (manifest.version !== pkg.version) {
    throw new Error(`Contract drift: manifest.json version (${manifest.version}) !== package.json (${pkg.version})`);
  }
  const bg = fs.readFileSync(path.join(SRC, 'background.js'), 'utf8');
  if (!new RegExp(`EXT_PROTOCOL\\s*=\\s*${PROTOCOL}\\b`).test(bg)) {
    throw new Error(`Contract drift: extension/background.js EXT_PROTOCOL !== ${PROTOCOL}`);
  }
  for (const val of Object.values(ERR)) {
    if (!bg.includes(`'${val}'`)) throw new Error(`Contract drift: ERR '${val}' missing in extension/background.js`);
  }
}

const what = process.argv[2] || 'all';
verifyContract();
if (what === 'icons' || what === 'all') icons();
if (what === 'firefox' || what === 'all') firefox();
