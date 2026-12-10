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

// "*.example.com" style wildcard host match (compiled regexes cached).
const WILDCARD_CACHE = new Map();
const MAX_WILDCARD_CACHE = 256;
function wildcardMatch(pattern, value) {
  const key = String(pattern || '');
  let re = WILDCARD_CACHE.get(key);
  if (!re) {
    if (WILDCARD_CACHE.size >= MAX_WILDCARD_CACHE) {
      WILDCARD_CACHE.delete(WILDCARD_CACHE.keys().next().value);
    }
    re = new RegExp('^' + key.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    WILDCARD_CACHE.set(key, re);
  }
  return re.test(value);
}

function extOf(name) {
  return path.extname(name || '').slice(1).toLowerCase();
}

function sanitizeTemplateSegment(val) {
  return String(val || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 80);
}

/**
 * Expand optional path tokens like {site}, {date}, {year}, {month}, {ext}, {category}.
 * Each token value is sanitized so untrusted URLs/filenames cannot traverse directories.
 */
function expandPathTemplate(template, ctx = {}) {
  const raw = String(template || '');
  if (!raw.includes('{')) return raw;
  const now = ctx.now instanceof Date ? ctx.now : new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  let site = ctx.site || '';
  if (!site && ctx.url) {
    try {
      site = new URL(ctx.url).hostname.toLowerCase();
    } catch {} // not a valid URL: leave site empty
  }
  const tokens = {
    site: sanitizeTemplateSegment(site) || 'unknown-site',
    date: `${yyyy}-${mm}-${dd}`,
    year: yyyy,
    month: mm,
    ext: sanitizeTemplateSegment(ctx.ext || extOf(ctx.filename || '')) || 'other',
    category: sanitizeTemplateSegment(ctx.category || '') || 'General',
  };
  return raw.replace(/\{(site|date|year|month|ext|category)\}/gi, (_, k) => tokens[k.toLowerCase()] || '');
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

function categoryDir(category, baseDir, ctx = null) {
  if (!category.dir) return baseDir;
  const expanded = ctx ? expandPathTemplate(category.dir, { category: category.name, ...ctx }) : category.dir;
  if (!expanded) return baseDir;
  return path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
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

module.exports = { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandPathTemplate, expandBatch, extractUrls, wildcardMatch, extOf };
