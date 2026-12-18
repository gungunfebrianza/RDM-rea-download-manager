'use strict';

// Importers for cURL commands, HAR archives, IDM .ef2 lists, and SHA256SUMS/MD5SUMS sidecars.

const { parseMetalink } = require('./metalink');

/** Split a shell command line into tokens respecting single/double quotes and backslash escapes. */
function tokenizeShell(input) {
  const s = String(input || '').replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ');
  const out = [];
  let cur = '';
  let quote = '';
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (esc) {
      cur += ch;
      esc = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      esc = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** Parse one or more `curl ...` commands into download input objects preserving headers, cookies & auth. */
function parseCurlCommands(text) {
  const raw = String(text || '').trim();
  if (!/\bcurl(?:\.exe)?\b/i.test(raw)) return [];
  // Split multiple curl commands if pasted together.
  const blocks = raw.split(/(?=^\s*curl(?:\.exe)?\s+)/im).filter((b) => /^\s*curl(?:\.exe)?\s+/i.test(b));
  const items = [];
  for (const block of blocks) {
    const tokens = tokenizeShell(block);
    let url = '';
    let referer = '';
    let cookies = '';
    let userAgent = '';
    let authorization = '';
    let auth = null;
    let filename = '';
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      const next = () => tokens[++i] || '';
      if (t === '-H' || t === '--header') {
        const hdr = next();
        const idx = hdr.indexOf(':');
        if (idx > 0) {
          const k = hdr.slice(0, idx).trim().toLowerCase();
          const v = hdr.slice(idx + 1).trim();
          if (k === 'cookie') cookies = cookies ? `${cookies}; ${v}` : v;
          else if (k === 'referer') referer = v;
          else if (k === 'user-agent') userAgent = v;
          else if (k === 'authorization' && /^(Bearer|Basic) /i.test(v)) authorization = v;
        }
      } else if (t === '-b' || t === '--cookie') {
        const v = next();
        cookies = cookies ? `${cookies}; ${v}` : v;
      } else if (t === '-e' || t === '--referer') {
        referer = next();
      } else if (t === '-A' || t === '--user-agent') {
        userAgent = next();
      } else if (t === '-u' || t === '--user') {
        const creds = next();
        const c = creds.indexOf(':');
        auth = c >= 0 ? { user: creds.slice(0, c), pass: creds.slice(c + 1) } : { user: creds, pass: '' };
      } else if (t === '-o' || t === '--output') {
        filename = next();
      } else if (t === '--url') {
        url = next();
      } else if (/^https?:\/\//i.test(t) && !url) {
        url = t;
      }
    }
    if (!url || !/^https?:\/\//i.test(url)) continue;
    items.push({
      url,
      ...(filename ? { filename } : {}),
      ...(referer ? { referer } : {}),
      ...(cookies ? { cookies } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(authorization ? { authorization } : {}),
      ...(auth ? { auth } : {}),
    });
  }
  return items;
}

/** Parse a browser HAR JSON file into download items preserving cookies, referer & headers. */
function parseHar(raw) {
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return [];
  }
  const entries = parsed?.log?.entries;
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const items = [];
  for (const e of entries) {
    const req = e?.request;
    if (!req || req.method !== 'GET' || !/^https?:\/\//i.test(req.url || '')) continue;
    if (seen.has(req.url)) continue;
    seen.add(req.url);
    const hdrs = Array.isArray(req.headers) ? req.headers : [];
    const getH = (name) => hdrs.find((h) => String(h?.name || '').toLowerCase() === name)?.value || '';
    const cookieFromArr = Array.isArray(req.cookies) && req.cookies.length
      ? req.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      : '';
    const cookies = getH('cookie') || cookieFromArr;
    const referer = getH('referer');
    const userAgent = getH('user-agent');
    const authz = getH('authorization');
    const size = Number(e?.response?.content?.size || 0);
    items.push({
      url: req.url,
      ...(referer ? { referer } : {}),
      ...(cookies ? { cookies } : {}),
      ...(userAgent ? { userAgent } : {}),
      ...(authz && /^(Bearer|Basic) /i.test(authz) ? { authorization: authz } : {}),
      ...(size > 0 ? { size } : {}),
    });
  }
  return items;
}

/** Parse an IDM .ef2 export file (`<` ... `>` blocks). */
function parseIdmEf2(text) {
  const raw = String(text || '');
  const items = [];
  const blockRe = /<\s*\r?\n([\s\S]*?)\r?\n\s*>/g;
  let m;
  while ((m = blockRe.exec(raw))) {
    const lines = m[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length || !/^https?:\/\//i.test(lines[0])) continue;
    const item = { url: lines[0] };
    for (let i = 1; i < lines.length; i++) {
      const idx = lines[i].indexOf(':');
      if (idx < 0) continue;
      const k = lines[i].slice(0, idx).trim().toLowerCase();
      const v = lines[i].slice(idx + 1).trim();
      if (k === 'cookie') item.cookies = v;
      else if (k === 'referer') item.referer = v;
      else if (k === 'user-agent') item.userAgent = v;
      else if (k === 'description') item.description = v;
      else if (k === 'filename') item.filename = v;
    }
    items.push(item);
  }
  return items;
}

/** Parse GNU/BSD checksum sidecar files (SHA256SUMS, SHA512SUMS, MD5SUMS, etc.) into Map<lowerFilename, { algorithm, hex }>. */
function parseChecksumSidecar(text) {
  const map = new Map();
  const algoByLen = { 32: 'md5', 40: 'sha1', 64: 'sha256', 128: 'sha512' };
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // BSD format: SHA256 (file.zip) = <hex>
    const bsd = /^(SHA-?512|SHA-?256|SHA-?1|MD5)\s*\(([^)]+)\)\s*=\s*([0-9a-f]{32,128})$/i.exec(line);
    if (bsd) {
      const hex = bsd[3].toLowerCase();
      const alg = algoByLen[hex.length];
      if (alg) map.set(bsd[2].trim().toLowerCase(), { algorithm: alg, hex });
      continue;
    }
    // GNU format: <hex>  [*| ]<filename>
    const gnu = /^([0-9a-f]{32,128})\s+\*?(.+)$/i.exec(line);
    if (gnu) {
      const hex = gnu[1].toLowerCase();
      const alg = algoByLen[hex.length];
      if (alg) {
        const name = gnu[2].trim().replace(/^.*[/\\]/, '').toLowerCase();
        if (name) map.set(name, { algorithm: alg, hex });
      }
    }
  }
  return map;
}

/** Auto-detect structured import formats (Metalink, HAR, cURL, IDM .ef2) and return normalized items, or null if plain text. */
function parseStructuredImport(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (/<metalink\b/i.test(s)) {
    const ml = parseMetalink(s);
    if (ml.length) return ml;
  }
  if (s.startsWith('{') && /"entries"\s*:/.test(s)) {
    const har = parseHar(s);
    if (har.length) return har;
  }
  if (/\bcurl(?:\.exe)?\s+/i.test(s)) {
    const curl = parseCurlCommands(s);
    if (curl.length) return curl;
  }
  if (/<\s*\r?\nhttps?:\/\//i.test(s)) {
    const ef2 = parseIdmEf2(s);
    if (ef2.length) return ef2;
  }
  return null;
}

module.exports = {
  parseCurlCommands,
  parseHar,
  parseIdmEf2,
  parseChecksumSidecar,
  parseStructuredImport,
};
