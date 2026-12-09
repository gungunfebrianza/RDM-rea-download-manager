'use strict';

const path = require('node:path');

const DEFAULT_CATEGORIES = [
  { id: 'general', name: 'General', exts: [], sites: [], dir: '' },
  { id: 'compressed', name: 'Compressed', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'iso', 'arj', 'lzh'], sites: [], dir: 'Compressed' },
  { id: 'documents', name: 'Documents', exts: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'epub', 'odt', 'csv'], sites: [], dir: 'Documents' },
  { id: 'music', name: 'Music', exts: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus'], sites: [], dir: 'Music' },
  { id: 'programs', name: 'Programs', exts: ['exe', 'msi', 'msix', 'apk', 'dmg', 'pkg', 'deb', 'rpm', 'appimage', 'bat'], sites: [], dir: 'Programs' },
  { id: 'video', name: 'Video', exts: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v', 'mpg', 'mpeg', '3gp', 'ts'], sites: [], dir: 'Video' },
];

// "*.example.com" style wildcard host match.
function wildcardMatch(pattern, value) {
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(value);
}

function extOf(name) {
  return path.extname(name || '').slice(1).toLowerCase();
}

// Category rules: a category matches if its extension list contains the file's
// extension and (when it has a site list) the host matches one of the sites.
function pickCategory(categories, filename, url) {
  const ext = extOf(filename);
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {} // not a URL: match by extension only
  for (const c of categories) {
    if (c.id === 'general') continue;
    const extOk = c.exts.length ? c.exts.includes(ext) : c.sites.length > 0;
    const siteOk = c.sites.length ? c.sites.some((s) => wildcardMatch(s, host)) : true;
    if (extOk && siteOk) return c;
  }
  return categories.find((c) => c.id === 'general') || categories[0];
}

function categoryDir(category, baseDir) {
  if (!category.dir) return baseDir;
  return path.isAbsolute(category.dir) ? category.dir : path.join(baseDir, category.dir);
}

/**
 * Expand a batch pattern with one "*" into concrete URLs.
 * { pattern, kind: 'numbers'|'letters', from, to, width }
 */
function expandBatch({ pattern, kind = 'numbers', from, to, width = 0 }) {
  const star = pattern.indexOf('*');
  if (star < 0) throw new Error('Pattern must contain a "*" wildcard');
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  const out = [];
  if (kind === 'letters') {
    let a = String(from || 'a').charCodeAt(0);
    let b = String(to || 'z').charCodeAt(0);
    if (a > b) [a, b] = [b, a];
    for (let c = a; c <= b; c++) out.push(head + String.fromCharCode(c) + tail);
  } else {
    let a = parseInt(from, 10);
    let b = parseInt(to, 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('From and To must be numbers');
    if (a > b) [a, b] = [b, a];
    if (b - a > 100000) throw new Error('Range too large (max 100000 files)');
    for (let n = a; n <= b; n++) out.push(head + String(n).padStart(width, '0') + tail);
  }
  return out;
}

const URL_RE = /\bhttps?:\/\/[^\s"'<>]+/gi;

const CLOSERS = { ')': '(', ']': '[', '}': '{' };

// Drop sentence punctuation and closing brackets that belong to the text around a URL,
// e.g. "(see https://x.com/a.zip)." -> https://x.com/a.zip. Balanced pairs such as
// .../File_(1).zip stay.
function trimUrl(url) {
  let u = url;
  for (;;) {
    const last = u[u.length - 1];
    if (/[.,;:!?]/.test(last)) u = u.slice(0, -1);
    else if (CLOSERS[last] && u.split(CLOSERS[last]).length < u.split(last).length) u = u.slice(0, -1);
    else return u;
  }
}

function extractUrls(text) {
  const found = (String(text || '').match(URL_RE) || []).map(trimUrl).filter((u) => /^[a-z]+:\/\/[^/]/i.test(u));
  return [...new Set(found)];
}

module.exports = { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandBatch, extractUrls, wildcardMatch, extOf };
