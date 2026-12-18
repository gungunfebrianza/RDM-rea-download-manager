'use strict';

// Crash-safe JSON persistence: durable atomic writes (sync and async), a rolling
// backup, and a reader that sets a damaged file aside instead of letting the next
// save erase it.

const fs = require('node:fs');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const BACKUP_EVERY_MS = 60000;
const KEEP_CORRUPT = 3;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const lastBackup = new Map(); // file -> time of the last .bak refresh
const lastWritten = new Map(); // file -> { size, mtimeMs } written by this process

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function renameWithRetryAsync(src, dest) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      if (RENAME_RETRY_CODES.has(err?.code) && attempt < 5) {
        await waitMs(25 * 2 ** attempt);
        continue;
      }
      throw err;
    }
  }
}

function renameWithRetrySync(src, dest) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if (RENAME_RETRY_CODES.has(err?.code) && attempt < 4) {
        // Brief spin-free pause via Atomics.wait when AV briefly holds the file on Windows.
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
        } catch {} // fallback if SharedArrayBuffer is unavailable
        continue;
      }
      throw err;
    }
  }
}

// A unique temp name per write: a temp file left by a crash (or held open by an
// antivirus scan) can never make the next save fail.
const tmpName = (file) => `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
const STALE_TMP_MS = 60000;

/** Remove temp files an interrupted save left next to `file` (older than a minute). */
function sweepTemp(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const n of names) {
    if (!n.startsWith(base + '.') || !n.endsWith('.tmp')) continue;
    const full = path.join(dir, n);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs < STALE_TMP_MS) continue;
      fs.rmSync(full, { force: true });
      removed++;
    } catch {} // raced with another sweep or still in use: try again next time
  }
  return removed;
}

function recordWritten(file) {
  try {
    const st = fs.statSync(file);
    lastWritten.set(file, { size: st.size, mtimeMs: st.mtimeMs });
  } catch {
    lastWritten.delete(file);
  }
}

async function recordWrittenAsync(file) {
  try {
    const st = await fsp.stat(file);
    lastWritten.set(file, { size: st.size, mtimeMs: st.mtimeMs });
  } catch {
    lastWritten.delete(file);
  }
}

/** Write to a temp file, fsync it, then rename over the target (sync, for shutdown/tests). */
function writeAtomic(file, text, { backup = false, backupEveryMs = BACKUP_EVERY_MS } = {}) {
  const tmp = tmpName(file);
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd); // data on disk before the rename makes it the live copy
    } finally {
      fs.closeSync(fd);
    }
    if (backup) rotateBackup(file, backupEveryMs);
    renameWithRetrySync(tmp, file);
    recordWritten(file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {} // best effort: the original write error is what matters
    throw err;
  }
}

/** Async equivalent of writeAtomic so routine saves never stall the main thread. */
async function writeAtomicAsync(file, text, { backup = false, backupEveryMs = BACKUP_EVERY_MS } = {}) {
  const tmp = tmpName(file);
  try {
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (backup) await rotateBackupAsync(file, backupEveryMs);
    await renameWithRetryAsync(tmp, file);
    await recordWrittenAsync(file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// Keep the previous good copy as .bak, refreshed at most once per interval.
function rotateBackup(file, everyMs) {
  const now = Date.now();
  if (now - (lastBackup.get(file) || 0) < everyMs) return;
  try {
    const prev = lastWritten.get(file);
    const st = fs.statSync(file);
    if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
      JSON.parse(fs.readFileSync(file, 'utf8')); // missing or damaged: keep the old backup
    }
    fs.copyFileSync(file, file + '.bak');
    lastBackup.set(file, now);
  } catch {} // a missed backup is retried on the next save; the save itself succeeded
}

async function rotateBackupAsync(file, everyMs) {
  const now = Date.now();
  if (now - (lastBackup.get(file) || 0) < everyMs) return;
  try {
    const prev = lastWritten.get(file);
    const st = await fsp.stat(file);
    if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
      JSON.parse(await fsp.readFile(file, 'utf8'));
    }
    await fsp.copyFile(file, file + '.bak');
    lastBackup.set(file, now);
  } catch {} // a missed backup is retried on the next save; the save itself succeeded
}

// Move a damaged file aside (kept for inspection) and drop all but the newest few.
function quarantine(file) {
  const dest = `${file}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file, dest);
  } catch {
    return null;
  }
  try {
    const prefix = path.basename(file) + '.corrupt-';
    const old = fs
      .readdirSync(path.dirname(file))
      .filter((n) => n.startsWith(prefix))
      .sort()
      .slice(0, -KEEP_CORRUPT);
    for (const n of old) fs.rmSync(path.join(path.dirname(file), n), { force: true });
  } catch {} // pruning old damaged copies is best effort
  return dest;
}

/**
 * Read JSON from `file`; if it is damaged, quarantine it and try `file.bak`.
 * Returns { data, source: 'main' | 'backup' | 'none', quarantined }.
 */
function readJsonSafe(file, valid = () => true) {
  sweepTemp(file);
  const attempt = (f) => {
    try {
      const data = JSON.parse(fs.readFileSync(f, 'utf8'));
      return valid(data) ? { ok: true, data } : { bad: true };
    } catch (err) {
      return err.code === 'ENOENT' ? { missing: true } : { bad: true };
    }
  };
  const main = attempt(file);
  if (main.ok) return { data: main.data, source: 'main', quarantined: null };
  const quarantined = main.bad ? quarantine(file) : null;
  const bak = attempt(file + '.bak');
  if (bak.ok) return { data: bak.data, source: 'backup', quarantined };
  return { data: null, source: 'none', quarantined };
}

module.exports = { writeAtomic, writeAtomicAsync, readJsonSafe, quarantine, sweepTemp };
