'use strict';

// Main-process helpers that do not need Electron: the persistent log and the
// clipboard change watcher.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLog } = require('../src/main/log');
const { ClipboardWatch } = require('../src/main/clipboard-watch');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-main-'));

test('log appends timestamped lines and creates its folder', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = createLog(path.join(dir, 'logs', 'main.log'), { echo: false });
  log.info('started', { v: 1 });
  log.warn('Main process was blocked for 2500 ms');
  log.error('two\nlines');
  await log.flush();
  const lines = fs.readFileSync(log.file, 'utf8').split('\n');
  assert.match(lines[0], /^\d{4}-\d\d-\d\dT[\d:.]+Z INFO started \{ v: 1 \}$/);
  assert.match(lines[1], / WARN Main process was blocked for 2500 ms$/);
  assert.match(lines[2], / ERROR two$/);
  assert.equal(lines[3], '    lines', 'continuation lines are indented');
});

test('log rotates to main.log.1 instead of growing without bound', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'main.log');
  const log = createLog(file, { maxBytes: 1000, echo: false });
  for (let i = 0; i < 100; i++) log.info(`line ${i} ${'x'.repeat(40)}`);
  await log.flush();
  assert.ok(fs.statSync(file).size <= 1000);
  assert.ok(fs.statSync(`${file}.1`).size <= 1000);
  assert.match(fs.readFileSync(file, 'utf8'), /line 99 /, 'newest lines are in main.log');
  assert.deepEqual(
    fs.readdirSync(dir).sort(),
    ['main.log', 'main.log.1'],
    'only one rotated copy'
  );
});

test('a log that cannot be written never throws, and recovers', async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'logs');
  fs.writeFileSync(blocker, 'a file where the folder should be');
  const log = createLog(path.join(blocker, 'main.log'), { echo: false });
  const errors = t.mock.method(console, 'error', () => {});
  log.warn('lost');
  log.warn('also lost');
  await log.flush();
  assert.equal(errors.mock.callCount(), 1, 'reports the failure once');
  fs.rmSync(blocker);
  log.warn('kept');
  await log.flush();
  assert.match(fs.readFileSync(log.file, 'utf8'), /WARN kept/);
});

// A stand-in for `wl-paste --watch echo`: prints a line per clipboard change.
const fakeWatcher = (script) => new ClipboardWatch(process.execPath, ['-e', script]);
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('clipboard watch reports a change only after the watcher signals one', async (t) => {
  // Reports one change 300 ms after starting, then stays alive like wl-paste does.
  const w = fakeWatcher("setTimeout(() => console.log('x'), 300); setInterval(() => {}, 1000)");
  t.after(() => w.stop());
  w.start();
  assert.equal(w.changed(), true, 'the first poll always reads');
  assert.equal(w.changed(), false, 'nothing changed since');
  await waitFor(() => w.dirty);
  assert.equal(w.changed(), true, 'the watcher saw a change');
  assert.equal(w.changed(), false);
});

test('clipboard watch falls back to reading every poll when the watcher exits', async (t) => {
  // GNOME: wl-paste --watch exits at once (no data-control protocol).
  const w = fakeWatcher('process.exit(1)');
  t.after(() => w.stop());
  w.start();
  w.changed();
  await waitFor(() => w.dead);
  assert.equal(w.changed(), true);
  assert.equal(w.changed(), true, 'every poll reads');
  w.start();
  assert.equal(w.child, null, 'not restarted after it died');
});

test('clipboard watch survives a missing watcher program', async (t) => {
  const w = new ClipboardWatch(path.join(os.tmpdir(), 'no-such-wl-paste'), ['--watch', 'echo']);
  t.after(() => w.stop());
  w.start();
  await waitFor(() => w.dead);
  assert.equal(w.changed(), true);
});
