'use strict';

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ReaDM/0.1';

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 64 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 64 }),
};

function buildHeaders(opts, extra = {}) {
  const h = { 'User-Agent': opts.userAgent || DEFAULT_UA, Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (opts.referer) h.Referer = opts.referer;
  if (opts.cookies) h.Cookie = opts.cookies;
  if (opts.auth && opts.auth.user) {
    h.Authorization = 'Basic ' + Buffer.from(`${opts.auth.user}:${opts.auth.pass || ''}`).toString('base64');
  }
  return Object.assign(h, opts.headers || {}, extra);
}

// GET with manual redirect following. Resolves with { res, url } once final headers arrive.
function request(url, opts = {}, extraHeaders = {}, redirects = 10) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new Error(`Invalid URL: ${url}`));
    }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error(`Unsupported protocol: ${u.protocol}`));

    const req = lib.request(
      u,
      { method: 'GET', headers: buildHeaders(opts, extraHeaders), agent: agents[u.protocol], timeout: opts.timeout || 30000 },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirects <= 0) return reject(new Error('Too many redirects'));
          const next = new URL(res.headers.location, u).toString();
          return resolve(request(next, opts, extraHeaders, redirects - 1));
        }
        resolve({ res, url: u.toString(), req });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Connection timed out')));
    req.on('error', reject);
    if (opts.signal) {
      if (opts.signal.aborted) req.destroy(new Error('aborted'));
      else {
        // One signal outlives many requests: drop the listener or it pins each req.
        const onAbort = () => req.destroy(new Error('aborted'));
        opts.signal.addEventListener('abort', onAbort, { once: true });
        req.once('close', () => opts.signal.removeEventListener('abort', onAbort));
      }
    }
    req.end();
  });
}

function parseContentRange(value) {
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(value || '');
  if (!m) return null;
  return { start: +m[1], end: +m[2], total: m[3] === '*' ? -1 : +m[3] };
}

function filenameFromDisposition(value) {
  if (!value) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) {
    try {
      return decodeURIComponent(star[2].trim().replace(/^"|"$/g, ''));
    } catch {}
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
  if (plain) return (plain[2] ?? plain[1]).trim();
  return null;
}

function filenameFromUrl(url) {
  try {
    const base = path.posix.basename(new URL(url).pathname);
    return base ? decodeURIComponent(base) : null;
  } catch {
    return null;
  }
}

// Device names Windows reserves in any folder, with or without an extension.
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\.|$)/i;
const MAX_NAME = 200;

function sanitizeFilename(name) {
  const strip = (s) => s.replace(/[. ]+$/, '').trim();
  let clean = strip(String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_'));
  if (clean.length > MAX_NAME) {
    // Shorten the base name, not the extension.
    const ext = path.extname(clean);
    const keep = ext.length > 0 && ext.length <= 16 ? ext : '';
    clean = strip(clean.slice(0, MAX_NAME - keep.length)) + keep;
  }
  if (RESERVED_NAME.test(clean)) clean = '_' + clean;
  return clean || 'download';
}

// Ask the server about a URL: final URL, size, filename, resume support.
// Returns the open response so the caller may reuse it as the first connection.
async function probe(url, opts = {}) {
  const { res, url: finalUrl, req } = await request(url, opts, { Range: 'bytes=0-' });
  if (res.statusCode >= 400) {
    res.resume();
    const err = new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
    err.statusCode = res.statusCode;
    throw err;
  }
  const range = res.statusCode === 206 ? parseContentRange(res.headers['content-range']) : null;
  const size = range ? range.total : res.headers['content-length'] ? +res.headers['content-length'] : -1;
  const name =
    filenameFromDisposition(res.headers['content-disposition']) || filenameFromUrl(finalUrl) || filenameFromUrl(url);
  return {
    res,
    req,
    finalUrl,
    size,
    resumable: !!range && range.start === 0 && size > 0,
    // Validators for If-Range: a resume must not stitch bytes of two versions together.
    etag: res.headers.etag || '',
    lastModified: res.headers['last-modified'] || '',
    filename: sanitizeFilename(name),
    mime: (res.headers['content-type'] || '').split(';')[0].trim(),
  };
}

module.exports = { request, probe, parseContentRange, filenameFromDisposition, filenameFromUrl, sanitizeFilename, DEFAULT_UA };
