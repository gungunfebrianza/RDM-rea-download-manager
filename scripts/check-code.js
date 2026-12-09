'use strict';

// `npm run check`: a few rules learned the hard way, run in CI next to the tests.
//
// 1. No silently swallowed errors. An empty `catch {}`, an empty
//    `.catch(() => {})` or an empty 'error' listener needs a comment, on the same
//    line or the line above, saying why ignoring the error is right. A swallowed
//    listen error once turned a test failure into a hang nobody could explain.
//    Best-effort cleanup (rm, unlink, close, kill, terminate) is exempt.
// 2. Tests start servers through test/helpers.js listen(), which uses port 0 and
//    rejects on a listen error, instead of calling server.listen() themselves.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['src', 'test', 'scripts', 'extension'];
const CLEANUP = /\b(rm|rmSync|unlink|close|kill|terminate|sync)\(/;

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.js')) yield p;
  }
}

const hasComment = (line) => /(^|\s)\/\/|\/\*/.test(line); // not the // inside a URL
const problems = [];

for (const top of DIRS) {
  const dir = path.join(ROOT, top);
  if (!fs.existsSync(dir)) continue;
  for (const file of walk(dir)) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (rel === 'scripts/check-code.js') continue; // its own patterns would match
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const isTest = /^test\/.*\.test\.js$/.test(rel);
    lines.forEach((line, i) => {
      const explained = hasComment(line) || hasComment(lines[i - 1] || '');
      const at = `${rel}:${i + 1}`;
      // An empty catch block: `catch {}`, `catch (e) {}`, or `catch {` followed by `}`.
      const emptyCatch = /\bcatch\s*(\([^)]*\))?\s*\{\s*\}/.test(line) || (/\bcatch\s*(\([^)]*\))?\s*\{\s*$/.test(line) && /^\s*\}/.test(lines[i + 1] || ''));
      if (emptyCatch && !explained) problems.push(`${at}  empty catch block: add a comment saying why the error can be ignored`);
      if (/\.catch\(\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)/.test(line) && !explained && !CLEANUP.test(line)) {
        problems.push(`${at}  .catch(() => {}) swallows the error: handle it, or add a comment saying why not`);
      }
      if (/\.(on|once)\(\s*['"]error['"]\s*,\s*(\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)/.test(line) && !explained) {
        problems.push(`${at}  empty 'error' listener: handle the error, or add a comment saying why not`);
      }
      if (isTest && /\.listen\(/.test(line)) problems.push(`${at}  start test servers with listen() from test/helpers.js (port 0, rejects on error)`);
    });
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem${problems.length === 1 ? '' : 's'} found`);
  process.exit(1);
}
console.log('check: ok');
