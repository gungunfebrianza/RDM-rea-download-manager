'use strict';

// A small persistent log for the main process. console output is invisible in an
// installed app, so warnings (main-thread stalls, a missing clipboard helper, a
// crashed renderer) are also appended here. One file plus one rotated copy keeps
// it bounded: when main.log passes maxBytes it becomes main.log.1.

const fsp = require('node:fs/promises');
const path = require('node:path');
const util = require('node:util');

const MAX_BYTES = 1024 * 1024;
const LEVELS = { info: 'INFO', warn: 'WARN', error: 'ERROR' };

function createLog(file, { maxBytes = MAX_BYTES, echo = true } = {}) {
  let size = -1; // unknown until the first write
  let queue = Promise.resolve();
  let failed = false;

  async function append(line) {
    if (size < 0) {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      size = await fsp.stat(file).then(
        (s) => s.size,
        () => 0
      );
    }
    const bytes = Buffer.byteLength(line);
    if (size > 0 && size + bytes > maxBytes) {
      await fsp.rename(file, `${file}.1`);
      size = 0;
    }
    await fsp.appendFile(file, line);
    size += bytes;
  }

  function write(level, args) {
    if (echo) (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(...args);
    const text = args.map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 4, breakLength: Infinity }))).join(' ');
    const line = `${new Date().toISOString()} ${LEVELS[level]} ${text.replace(/\r?\n/g, '\n    ')}\n`;
    queue = queue
      .then(() => append(line))
      .catch((err) => {
        // Logging must never take the app down. Say so once on stderr, then keep trying.
        size = -1;
        if (!failed) console.error(`Could not write ${file}: ${err.message}`);
        failed = true;
      });
  }

  return {
    file,
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    /** Resolves once every line written so far is on disk. */
    flush: () => queue,
  };
}

module.exports = { createLog, MAX_BYTES };
