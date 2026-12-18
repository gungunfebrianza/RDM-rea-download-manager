'use strict';

// Worker thread for off-main-thread file checksum verification using 1 MB read buffers.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { parentPort } = require('node:worker_threads');

const READ_HWM = 1024 * 1024;

parentPort.on('message', ({ id, filePath, algorithm }) => {
  try {
    const hash = crypto.createHash(algorithm);
    const stream = fs.createReadStream(filePath, { highWaterMark: READ_HWM });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => parentPort.postMessage({ id, error: err.message }));
    stream.on('end', () => parentPort.postMessage({ id, hex: hash.digest('hex') }));
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
