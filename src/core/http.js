'use strict';

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { DohResolver } = require('./dns');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ReaDM/0.1';

const FATAL_TLS_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

let agents = makeAgents();
const dnsResolver = new DohResolver({ mode: 'system' });
const dohLookup = dnsResolver.createLookup();

function makeAgents() {
  return {
    'http:': new http.Agent({ keepAlive: true, maxSockets: 128, autoSelectFamily: true }),
    'https:': new https.Agent({ keepAlive: true, maxSockets: 128, autoSelectFamily: true }),
  };
}

function resetAgents() {
  agents['http:'].destroy();
  agents['https:'].destroy();
  agents = makeAgents();
}

function configureDns(config = {}) {
  dnsResolver.configure(config);
  resetAgents();
}

function getDnsConfig() {
  return { ...dnsResolver.config };
}

function hostFromUrl(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function parseAltnameMismatch(message) {
  const hostMatch = /\b(?:Host|IP):\s*([^.\s][^\s]*?)\.?\s+is not in the cert's/i.exec(message || '');
  const altMatch = /cert's (?:altnames|list):\s*(.+)$/i.exec(message || '');
  const requested = hostMatch ? hostMatch[1].replace(/\.$/, '') : '';
  const presented = altMatch
    ? altMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^(?:DNS|IP Address):/i, '').trim())
        .filter(Boolean)
    : [];
  return { requested, presented };
}

/** Turn low-level TLS and DNS socket errors into actionable messages while preserving code/fatal. */
function formatNetworkError(err, url = '') {
  if (!err || typeof err !== 'object' || err._formattedNetworkError) return err;
  const code = err.code || '';
  const raw = String(err.message || '');
  const fallbackHost = err.hostname || hostFromUrl(url);

  let message = null;
  let fatal = !!err.fatal;

  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /ERR_TLS_CERT_ALTNAME_INVALID|not in the cert's altnames/i.test(raw)) {
    const { requested, presented } = parseAltnameMismatch(raw);
    const host = requested || fallbackHost || 'the requested host';
    const shown = presented.slice(0, 2).join(', ');
    message = shown
      ? `TLS certificate mismatch: connected to "${shown}" instead of "${host}" (often caused by ISP/network DNS filtering or a captive portal). Try enabling or switching DNS over HTTPS in Options → Connection.`
      : `TLS certificate mismatch for "${host}" (often caused by ISP/network DNS filtering or a captive portal). Try enabling or switching DNS over HTTPS in Options → Connection.`;
    fatal = true;
  } else if (FATAL_TLS_CODES.has(code)) {
    const host = fallbackHost || 'the server';
    message = `TLS certificate check failed for "${host}" (${code}): ${raw}`;
    fatal = true;
  } else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    const host = fallbackHost || 'the host';
    message = `Could not resolve "${host}". Check your connection or DNS over HTTPS settings in Options → Connection.`;
  }

  if (!message) return err;
  const wrapped = new Error(message);
  wrapped.code = code || undefined;
  wrapped.hostname = fallbackHost || undefined;
  wrapped.fatal = fatal;
  wrapped.rawMessage = raw;
  wrapped._formattedNetworkError = true;
  return wrapped;
}

function buildHeaders(opts, extra = {}) {
  const h = { 'User-Agent': opts.userAgent || DEFAULT_UA, Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (opts.referer) h.Referer = opts.referer;
  if (opts.cookies) h.Cookie = opts.cookies;
  if (opts.auth && opts.auth.user) {
    h.Authorization = 'Basic ' + Buffer.from(`${opts.auth.user}:${opts.auth.pass || ''}`).toString('base64');
  } else if (opts.authorization) {
    h.Authorization = opts.authorization; // the browser's own login header for this site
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

    const lookup = opts.lookup || (dnsResolver.config.mode !== 'system' ? dohLookup : undefined);
    const reqOpts = {
      method: opts.method || 'GET',
      headers: buildHeaders(opts, extraHeaders),
      agent: opts.agent !== undefined ? opts.agent : opts.ca ? undefined : agents[u.protocol],
      timeout: opts.timeout || 30000,
    };
    if (lookup) reqOpts.lookup = lookup;
    if (opts.ca) reqOpts.ca = opts.ca;

    const req = lib.request(u, reqOpts, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        const nextUrl = new URL(res.headers.location, u);
        const crossOrigin = nextUrl.origin !== u.origin;
        const nextOpts = crossOrigin ? { ...opts, auth: null, authorization: '', cookies: '' } : opts;
        const nextExtra = crossOrigin
          ? Object.fromEntries(Object.entries(extraHeaders || {}).filter(([k]) => !/^(authorization|cookie)$/i.test(k)))
          : extraHeaders;
        return resolve(request(nextUrl.toString(), nextOpts, nextExtra, redirects - 1));
      }
      resolve({ res, url: u.toString(), req });
    });
    req.on('timeout', () => req.destroy(new Error('Connection timed out')));
    req.on('error', (err) => reject(formatNetworkError(err, u.toString())));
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
    } catch {} // malformed percent-encoding: fall back to the plain filename=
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

// Lightweight metadata probe for UI dialogs: tries HEAD first to avoid transferring
// body bytes, then falls back to GET Range: bytes=0- when HEAD is rejected or incomplete.
async function probeMeta(url, opts = {}) {
  try {
    const { res, url: finalUrl } = await request(url, { ...opts, method: 'HEAD' });
    res.resume();
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const size = res.headers['content-length'] ? +res.headers['content-length'] : -1;
      const acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase();
      if (size > 0 || acceptRanges === 'bytes' || res.headers['content-disposition']) {
        const name =
          filenameFromDisposition(res.headers['content-disposition']) || filenameFromUrl(finalUrl) || filenameFromUrl(url);
        return {
          finalUrl,
          size,
          resumable: acceptRanges === 'bytes' && size > 0,
          etag: res.headers.etag || '',
          lastModified: res.headers['last-modified'] || '',
          filename: sanitizeFilename(name),
          mime: (res.headers['content-type'] || '').split(';')[0].trim(),
        };
      }
    } else if (res.statusCode >= 400 && ![400, 403, 405, 501].includes(res.statusCode)) {
      const err = new Error(`HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
      err.statusCode = res.statusCode;
      throw err;
    }
  } catch (err) {
    if (err.fatal || (err.statusCode && ![400, 403, 405, 501].includes(err.statusCode))) throw err;
  }
  const p = await probe(url, opts);
  p.res.destroy();
  return p;
}

module.exports = {
  request,
  probe,
  probeMeta,
  configureDns,
  getDnsConfig,
  resetAgents,
  formatNetworkError,
  parseContentRange,
  filenameFromDisposition,
  filenameFromUrl,
  sanitizeFilename,
  DEFAULT_UA,
};
