'use strict';
// Renders the app icon (drawn in code by src/main/icon.js) to build/icon.png for the installer.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { appIcon } = require('../src/main/icon');

app.whenReady().then(() => {
  const out = path.join(__dirname, '..', 'build', 'icon.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const img = appIcon();
  fs.writeFileSync(out, img.resize({ width: 256, height: 256 }).toPNG());
  console.log('wrote', out, img.getSize());
  app.quit();
});
