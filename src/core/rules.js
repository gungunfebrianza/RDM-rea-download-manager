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

const MAX_BATCH_URLS = 100000;

/**
 * Expand multi-range patterns ([01-10], [01-10:2], [a-f], {en,de,fr}) recursively.
 * Returns null if the pattern contains no bracket/brace range expressions.
 */
function expandRangeExpressions(pattern) {
  const tokenRe = /\[(\d+)-(\d+)(?::(\d+))?\]|\[([a-z])-([a-z])\]|\{([^{}]+)\}/i;
  if (!tokenRe.test(pattern)) return null;
  const expandOne = (str, out) => {
    const m = tokenRe.exec(str);
    if (!m) {
      if (out.length >= MAX_BATCH_URLS) throw new Error(`Range too large (max ${MAX_BATCH_URLS} files)`);
      out.push(str);
      return;
    }
    const head = str.slice(0, m.index);
    const tail = str.slice(m.index + m[0].length);
    let values = [];
    if (m[1] !== undefined) {
      let a = parseInt(m[1], 10);
      let b = parseInt(m[2], 10);
      const step = Math.max(1, m[3] ? parseInt(m[3], 10) : 1);
      const pad = m[1].startsWith('0') && m[1].length > 1 ? m[1].length : 0;
      if (a > b) [a, b] = [b, a];
      for (let n = a; n <= b; n += step) {
        values.push(pad ? String(n).padStart(pad, '0') : String(n));
        if (values.length > MAX_BATCH_URLS) throw new Error(`Range too large (max ${MAX_BATCH_URLS} files)`);
      }
    } else if (m[4] !== undefined) {
      let a = m[4].charCodeAt(0);
      let b = m[5].charCodeAt(0);
      if (a > b) [a, b] = [b, a];
      for (let c = a; c <= b; c++) values.push(String.fromCharCode(c));
    } else if (m[6] !== undefined) {
      values = m[6].split(',').map((v) => v.trim()).filter(Boolean);
    }
    for (const v of values) expandOne(head + v + tail, out);
  };
  const out = [];
  expandOne(pattern, out);
  return out;
}

/**
 * Expand a batch pattern with one "*" or bracket/brace ranges ([01-10], [a-z], {en,de}) into concrete URLs.
 * { pattern, kind: 'numbers'|'letters', from, to, width, step }
 */
function expandBatch({ pattern, kind = 'numbers', from, to, width = 0, step = 1 }) {
  const star = pattern.indexOf('*');
  if (star < 0) {
    const ranged = expandRangeExpressions(pattern);
    if (ranged) return ranged;
    throw new Error('Pattern must contain a "*" wildcard or range like [01-10] / {a,b}');
  }
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  const out = [];
  const inc = Math.max(1, parseInt(step, 10) || 1);
  if (kind === 'letters') {
    let a = String(from || 'a').charCodeAt(0);
    let b = String(to || 'z').charCodeAt(0);
    if (a > b) [a, b] = [b, a];
    for (let c = a; c <= b; c += inc) out.push(head + String.fromCharCode(c) + tail);
  } else {
    let a = parseInt(from, 10);
    let b = parseInt(to, 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('From and To must be numbers');
    if (a > b) [a, b] = [b, a];
    if (Math.floor((b - a) / inc) > MAX_BATCH_URLS) throw new Error(`Range too large (max ${MAX_BATCH_URLS} files)`);
    for (let n = a; n <= b; n += inc) out.push(head + String(n).padStart(width, '0') + tail);
  }
  // If the pattern also contains inline [01-05] / {en,de} tokens alongside *, expand them too.
  if (/\[[^\]]+\]|\{[^{}]+\}/.test(head + tail)) {
    const expanded = [];
    for (const u of out) {
      const sub = expandRangeExpressions(u);
      if (sub) {
        for (const s of sub) {
          if (expanded.length >= MAX_BATCH_URLS) throw new Error(`Range too large (max ${MAX_BATCH_URLS} files)`);
          expanded.push(s);
        }
      } else {
        expanded.push(u);
      }
    }
    return expanded;
  }
  return out;
}

/**
 * Evaluate smart routing rules against a download's URL, filename, MIME type, and size.
 * First matching enabled rule wins.
 */
function matchRoutingRules(rules, { url = '', filename = '', mime = '', size = -1 } = {}) {
  if (!Array.isArray(rules) || !rules.length) return null;
  const ext = extOf(filename);
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {} // invalid URL: skip host check
  const mimeLower = String(mime || '').toLowerCase();
  const sizeMB = size > 0 ? size / (1024 * 1024) : -1;

  for (const r of rules) {
    if (!r || r.enabled === false) continue;
    let hasCondition = false;
    if (r.site) {
      hasCondition = true;
      if (!host || !wildcardMatch(r.site, host)) continue;
    }
    if (r.ext) {
      hasCondition = true;
      const exts = String(r.ext).toLowerCase().split(/[\s,]+/).map((x) => x.replace(/^\.+/, '')).filter(Boolean);
      if (!exts.length || !exts.includes(ext)) continue;
    }
    if (r.mime) {
      hasCondition = true;
      if (!mimeLower || !wildcardMatch(r.mime, mimeLower)) continue;
    }
    if (r.urlRegex) {
      hasCondition = true;
      try {
        if (!new RegExp(r.urlRegex, 'i').test(url)) continue;
      } catch {
        continue; // invalid user regex: skip safely
      }
    }
    if (r.minSizeMB > 0) {
      hasCondition = true;
      if (!(sizeMB >= r.minSizeMB)) continue;
    }
    if (r.maxSizeMB > 0) {
      hasCondition = true;
      if (!(sizeMB > 0 && sizeMB <= r.maxSizeMB)) continue;
    }
    if (hasCondition) return r;
  }
  return null;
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

module.exports = { DEFAULT_CATEGORIES, pickCategory, categoryDir, expandPathTemplate, expandBatch, matchRoutingRules, extractUrls, wildcardMatch, extOf };
