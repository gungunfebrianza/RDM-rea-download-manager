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
// 3. Inside `try` in an async function, `return someCall()` must be
//    `return await someCall()`. Without the await a rejected promise skips the
//    catch: the capture server once left a browser request hanging forever that
//    way. A call that is known to be synchronous can say so in a comment.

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

// Rule 3. Indent-based, which fits this codebase (2-space indent, one statement
// per line): find each `try {`, its block, and the function around it.
const indentOf = (line) => line.match(/^\s*/)[0].length;
const FN_HEAD = /\bfunction\b|=>|^\s*(static\s+)?(async\s+)?[\w$]+\s*\([^)]*\)\s*\{\s*$/;
// Calls known to be synchronous: the capture server's send(), and plain
// array, string, JSON and Math work.
const SYNC_CALL = /^(send|fail|String|Number|Boolean|JSON\.\w+|Math\.\w+|Object\.\w+|[\w$.]+\.(map|filter|join|slice|split|trim|replace|toString|includes|some|every|find))$/;
function unawaitedReturns(lines) {
  const found = [];
  lines.forEach((line, i) => {
    if (!/^\s*try\s*\{\s*$/.test(line)) return;
    const ind = indentOf(line);
    let fn = '';
    for (let j = i - 1; j >= 0; j--) {
      if (lines[j].trim() && indentOf(lines[j]) < ind && FN_HEAD.test(lines[j])) { fn = lines[j]; break; }
    }
    if (!/\basync\b/.test(fn)) return;
    for (let k = i + 1; k < lines.length; k++) {
      const l = lines[k];
      if (l.trim() && indentOf(l) <= ind) break; // `} catch` / `} finally` ends the try block
      const m = /^\s*return\s+(?!await\b)([\w$.]+)\s*\(/.exec(l);
      if (m && !SYNC_CALL.test(m[1])) found.push(k);
    }
  });
  return found;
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
    for (const k of unawaitedReturns(lines)) {
      if (hasComment(lines[k]) || hasComment(lines[k - 1] || '')) continue;
      problems.push(`${rel}:${k + 1}  return without await inside try in an async function: a rejection would skip the catch (write \`return await\`)`);
    }
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`\n${problems.length} problem${problems.length === 1 ? '' : 's'} found`);
  process.exit(1);
}
console.log('check: ok');
