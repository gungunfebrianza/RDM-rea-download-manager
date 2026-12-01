'use strict';

const { parentPort } = require('node:worker_threads');

parentPort.on('message', ({ id, value }) => {
  try {
    parentPort.postMessage({ id, text: JSON.stringify(value) });
  } catch (err) {
    parentPort.postMessage({ id, error: err?.message || String(err) });
  }
});
