'use strict';

const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const net = require('node:net');
const path = require('node:path');
const zlib = require('node:zlib');
const { DohResolver } = require('./dns');
const { normalizeProxyConfig, resolveProxyForUrl, createProxyAgent } = require('./proxy');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 ReaDM/0.1';
const SOCKET_HWM = 256 * 1024;
const H2_MAX_SESSIONS = 64;
const H2_MAX_PER_ORIGIN = 8;
const H2_STREAM_WINDOW = 4 * 1024 * 1024;
const H2_SESSION_WINDOW = 16 * 1024 * 1024;
const H2_MAX_FRAME_SIZE = 65536;
const H2_IDLE_MS = 30000;
const H2_SKIP_TTL_MS = 5 * 60 * 1000;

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
const httpConfig = { http2: true, preferChromiumNet: false, customTransport: null, proxy: normalizeProxyConfig() };
const proxyAgentCache = new Map(); // key -> Agent
const h2Sessions = new Map(); // sessionId -> { id, origin, session, idleTimer, activeStreams }
const h2ByOrigin = new Map(); // origin -> Set<entry>
const h2Inflight = new Map(); // origin -> Promise<entry>
const h2Skip = new Map(); // origin -> expiresAt
let h2Seq = 0;

function makeAgents() {
  return {
    'http:': new http.Agent({ keepAlive: true, maxSockets: 128, autoSelectFamily: true }),
    'https:': new https.Agent({ keepAlive: true, maxSockets: 128, maxCachedSessions: 128, autoSelectFamily: true }),
  };
}

function removeH2Entry(entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  h2Sessions.delete(entry.id);
  const pool = h2ByOrigin.get(entry.origin);
  if (pool) {
    pool.delete(entry);
    if (!pool.size) h2ByOrigin.delete(entry.origin);
  }
}

function closeHttp2Sessions() {
  for (const entry of [...h2Sessions.values()]) {
    removeH2Entry(entry);
    try {
      entry.session.close();
    } catch {} // best-effort shutdown of pooled HTTP/2 sessions
  }
  h2Sessions.clear();
  h2ByOrigin.clear();
  h2Inflight.clear();
  h2Skip.clear();
}

function resetAgents() {
  agents['http:'].destroy();
  agents['https:'].destroy();
  agents = makeAgents();
  closeHttp2Sessions();
}

function configureHttp(config = {}) {
  if ('http2' in config) {
    httpConfig.http2 = !!config.http2;
    if (!httpConfig.http2) closeHttp2Sessions();
  }
  if ('preferChromiumNet' in config) {
    httpConfig.preferChromiumNet = !!config.preferChromiumNet;
  }
  if ('customTransport' in config) {
    httpConfig.customTransport = typeof config.customTransport === 'function' ? config.customTransport : null;
  }
  if ('proxy' in config) {
    httpConfig.proxy = normalizeProxyConfig(config.proxy || {});
    for (const ag of proxyAgentCache.values()) ag.destroy?.();
    proxyAgentCache.clear();
  }
}

function getHttpConfig() {
  return { http2: httpConfig.http2, preferChromiumNet: httpConfig.preferChromiumNet, proxy: { ...httpConfig.proxy } };
}

function getProxyUrlFor(url, overrideProxy = null) {
  const desc = resolveProxyForUrl(url, overrideProxy || httpConfig.proxy);
  return desc ? desc.href : '';
}

function getProxyAgentFor(u, overrideProxy = null) {
  const desc = resolveProxyForUrl(u, overrideProxy || httpConfig.proxy);
  if (!desc) return null;
  const key = `${desc.scheme}|${desc.host}|${desc.port}|${desc.user}|${u.protocol}`;
  let ag = proxyAgentCache.get(key);
  if (!ag) {
    if (proxyAgentCache.size >= 16) {
      const oldest = proxyAgentCache.keys().next().value;
      proxyAgentCache.get(oldest)?.destroy?.();
      proxyAgentCache.delete(oldest);
    }
    ag = createProxyAgent(desc, u.protocol);
    proxyAgentCache.set(key, ag);
  }
  return ag;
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

function detectWafBlock(statusCode, headers = {}) {
  if (statusCode !== 403 && statusCode !== 503) return false;
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) h[k.toLowerCase()] = String(v || '');
  const ct = h['content-type'] || '';
  const server = h.server || '';
  if (h['cf-mitigated'] || h['x-datadome'] || h['x-sucuri-id']) return true;
  if (/cloudflare|akamai|ddos-guard|sucuri|imperva/i.test(server) && (statusCode === 403 || /^text\/html/i.test(ct))) return true;
  if (statusCode === 403 && /^text\/html/i.test(ct)) return true;
  return false;
}

function buildHeaders(opts, extra = {}) {
  const encoding = opts.allowCompression ? 'br, gzip, deflate' : 'identity';
  const h = { 'User-Agent': opts.userAgent || DEFAULT_UA, Accept: '*/*', 'Accept-Encoding': encoding };
  if (opts.referer) h.Referer = opts.referer;
  if (opts.cookies) h.Cookie = opts.cookies;
  if (opts.extraHeaders && typeof opts.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(opts.extraHeaders)) {
      if (typeof v === 'string' && v && /^(sec-ch-ua|sec-ch-ua-mobile|sec-ch-ua-platform|sec-fetch-site|sec-fetch-mode|sec-fetch-dest|accept-language)$/i.test(k)) {
        h[k] = v.slice(0, 512);
      }
    }
  }
  if (opts.auth && opts.auth.user) {
    h.Authorization = 'Basic ' + Buffer.from(`${opts.auth.user}:${opts.auth.pass || ''}`).toString('base64');
  } else if (opts.authorization) {
    h.Authorization = opts.authorization; // the browser's own login header for this site
  }
  return Object.assign(h, opts.headers || {}, extra);
}

function maybeDecompress(res, allowCompression) {
  if (!allowCompression) return res;
  const ce = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
  if (!ce || ce === 'identity') return res;
  let decoder = null;
  if (ce === 'br') decoder = zlib.createBrotliDecompress();
  else if (ce === 'gzip' || ce === 'x-gzip') decoder = zlib.createGunzip();
  else if (ce === 'deflate') decoder = zlib.createInflate();
  if (!decoder) return res;
  decoder.statusCode = res.statusCode;
  decoder.statusMessage = res.statusMessage;
  decoder.headers = res.headers;
  decoder.complete = false;
  res.on('error', (err) => decoder.destroy(err));
  decoder.once('end', () => (decoder.complete = true));
  const origDestroy = decoder.destroy.bind(decoder);
  decoder.destroy = (err) => {
    res.destroy();
    return origDestroy(err);
  };
  return res.pipe(decoder);
}

function reportSocketFailure(err) {
  if (!err || !err.address) return;
  const fam = net.isIP(err.address);
  if (fam && ['EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNREFUSED'].includes(err.code)) {
    dnsResolver.reportFamilyFailure(fam);
  }
}

function canUseHttp2(u, opts) {
  if (!httpConfig.http2 || opts.http2 === false || u.protocol !== 'https:' || opts.agent !== undefined) return false;
  const skipUntil = h2Skip.get(u.origin);
  if (skipUntil && skipUntil > Date.now()) return false;
  if (skipUntil) h2Skip.delete(u.origin);
  return true;
}

function markH2Skip(origin) {
  if (h2Skip.size > 128) h2Skip.delete(h2Skip.keys().next().value);
  h2Skip.set(origin, Date.now() + H2_SKIP_TTL_MS);
}

function armH2Idle(entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  if (entry.activeStreams > 0) return;
  entry.idleTimer = setTimeout(() => {
    if (h2Sessions.get(entry.id) === entry && entry.activeStreams <= 0) {
      removeH2Entry(entry);
      try {
        entry.session.close();
      } catch {} // idle H2 session cleanup
    }
  }, H2_IDLE_MS);
  entry.idleTimer.unref?.();
}

function touchH2Entry(entry) {
  if (h2Sessions.has(entry.id)) {
    h2Sessions.delete(entry.id);
    h2Sessions.set(entry.id, entry);
  }
}

function evictIdleH2IfNeeded() {
  if (h2Sessions.size < H2_MAX_SESSIONS) return;
  let victim = null;
  for (const e of h2Sessions.values()) {
    if (e.activeStreams <= 0) {
      victim = e;
      break;
    }
  }
  if (!victim) victim = h2Sessions.values().next().value;
  if (victim) {
    removeH2Entry(victim);
    try {
      victim.session.close();
    } catch {} // evicting oldest H2 session
  }
}

function openHttp2Session(u, opts, lookup) {
  const origin = u.origin;
  return new Promise((resolve, reject) => {
    const connectOpts = {
      ALPNProtocols: ['h2', 'http/1.1'],
      settings: {
        initialWindowSize: H2_STREAM_WINDOW,
        maxFrameSize: H2_MAX_FRAME_SIZE,
      },
    };
    if (lookup) connectOpts.lookup = lookup;
    if (opts.ca) connectOpts.ca = opts.ca;
    const session = http2.connect(origin, connectOpts);
    session.unref?.();
    let settled = false;
    const timeoutMs = Math.min(opts.timeout || 30000, 10000);
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        session.destroy();
        reject(new Error('H2 connect timed out'));
      }
    }, timeoutMs);
    timer.unref?.();

    const entry = { id: ++h2Seq, origin, session, idleTimer: null, activeStreams: 0 };
    const drop = () => removeH2Entry(entry);

    session.once('connect', (_sess, socket) => {
      clearTimeout(timer);
      socket?.setNoDelay?.(true);
      if (socket?.remoteAddress) {
        const fam = net.isIP(socket.remoteAddress);
        if (fam) dnsResolver.reportFamilySuccess(fam);
      }
      if (settled) return;
      settled = true;
      if (socket?.alpnProtocol && socket.alpnProtocol !== 'h2') {
        markH2Skip(origin);
        session.destroy();
        return reject(Object.assign(new Error('ALPN fallback'), { h2Fallback: true }));
      }
      try {
        session.setLocalWindowSize?.(H2_SESSION_WINDOW);
      } catch {} // best-effort: some Node builds restrict local window expansion
      evictIdleH2IfNeeded();
      h2Sessions.set(entry.id, entry);
      let pool = h2ByOrigin.get(origin);
      if (!pool) h2ByOrigin.set(origin, (pool = new Set()));
      pool.add(entry);
      armH2Idle(entry);
      resolve(entry);
    });
    session.once('goaway', drop);
    session.once('close', drop);
    session.on('error', (err) => {
      clearTimeout(timer);
      reportSocketFailure(err);
      drop();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function getHttp2Session(u, opts, lookup) {
  const origin = u.origin;
  const pool = h2ByOrigin.get(origin);
  const live = [];
  if (pool) {
    for (const entry of [...pool]) {
      if (entry.session.destroyed || entry.session.closed) removeH2Entry(entry);
      else live.push(entry);
    }
  }
  // For parallel multi-connection workers, prefer an idle H2 session or open a fresh
  // TCP/H2 connection up to H2_MAX_PER_ORIGIN so workers get independent congestion windows.
  if (opts.parallelSocket) {
    const idle = live.find((e) => e.activeStreams === 0);
    if (idle) {
      touchH2Entry(idle);
      return Promise.resolve(idle);
    }
    if (live.length < H2_MAX_PER_ORIGIN) {
      return openHttp2Session(u, opts, lookup);
    }
    live.sort((a, b) => a.activeStreams - b.activeStreams);
    touchH2Entry(live[0]);
    return Promise.resolve(live[0]);
  }
  if (live.length) {
    live.sort((a, b) => a.activeStreams - b.activeStreams);
    touchH2Entry(live[0]);
    return Promise.resolve(live[0]);
  }
  // Deduplicate simultaneous cold-start connects for the same origin.
  let pending = h2Inflight.get(origin);
  if (!pending) {
    pending = openHttp2Session(u, opts, lookup).finally(() => {
      if (h2Inflight.get(origin) === pending) h2Inflight.delete(origin);
    });
    h2Inflight.set(origin, pending);
  }
  return pending;
}

function requestHttp2(u, opts, extraHeaders, lookup, redirects, trail) {
  return getHttp2Session(u, opts, lookup).then(
    (entry) =>
      new Promise((resolve, reject) => {
        const session = entry.session;
        const rawHeaders = buildHeaders(opts, extraHeaders);
        const h2Headers = {
          ':method': opts.method || 'GET',
          ':path': `${u.pathname || '/'}${u.search || ''}`,
          ':scheme': 'https',
          ':authority': u.host,
        };
        for (const [k, v] of Object.entries(rawHeaders)) {
          const lk = k.toLowerCase();
          if (lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding' || lk === 'upgrade' || lk === 'host') continue;
          h2Headers[lk] = v;
        }
        entry.activeStreams++;
        clearTimeout(entry.idleTimer);
        let released = false;
        const releaseStream = () => {
          if (released) return;
          released = true;
          entry.activeStreams = Math.max(0, entry.activeStreams - 1);
          armH2Idle(entry);
        };
        const stream = session.request(h2Headers, { endStream: true, highWaterMark: SOCKET_HWM });
        stream.once('close', releaseStream);
        stream.setTimeout(opts.timeout || 30000, () => stream.destroy(new Error('Connection timed out')));
        let settled = false;
        let onAbort = null;
        if (opts.signal) {
          if (opts.signal.aborted) {
            stream.destroy(new Error('aborted'));
            releaseStream();
            return reject(new Error('aborted'));
          }
          onAbort = () => stream.destroy(new Error('aborted'));
          opts.signal.addEventListener('abort', onAbort, { once: true });
          stream.once('close', () => opts.signal.removeEventListener('abort', onAbort));
        }
        stream.once('response', (headers) => {
          if (settled) return;
          settled = true;
          const statusCode = Number(headers[':status'] || 0);
          stream.statusCode = statusCode;
          stream.statusMessage = '';
          stream.headers = headers;
          stream.complete = false;
          stream.once('end', () => (stream.complete = true));
          if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
            stream.resume();
            if (redirects <= 0) return reject(new Error('Too many redirects'));
            const nextUrl = new URL(headers.location, u);
            const crossOrigin = nextUrl.origin !== u.origin;
            const nextOpts = crossOrigin ? { ...opts, auth: null, authorization: '', cookies: '', extraHeaders: null } : opts;
            const nextExtra = crossOrigin
              ? Object.fromEntries(Object.entries(extraHeaders || {}).filter(([k]) => !/^(authorization|cookie|sec-fetch-site)$/i.test(k)))
              : extraHeaders;
            return resolve(request(nextUrl.toString(), nextOpts, nextExtra, redirects - 1, [...trail, { url: u.toString(), status: statusCode }]));
          }
          const body = maybeDecompress(stream, opts.allowCompression);
          resolve({ res: body, url: u.toString(), req: stream, httpVersion: '2.0', redirectChain: trail });
        });
        stream.on('error', (err) => {
          releaseStream();
          if (!settled) {
            settled = true;
            reject(formatNetworkError(err, u.toString()));
          }
        });
      })
  );
}

// GET with manual redirect following. Resolves with { res, url } once final headers arrive.
function request(url, opts = {}, extraHeaders = {}, redirects = 10, trail = []) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return Promise.reject(new Error(`Invalid URL: ${url}`));
  }
  const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
  if (!lib) return Promise.reject(new Error(`Unsupported protocol: ${u.protocol}`));

  if (httpConfig.customTransport && (opts.useChromiumNet || httpConfig.preferChromiumNet) && !opts.agent && !opts.ca && !opts.lookup) {
    return httpConfig.customTransport(u, opts, extraHeaders, redirects, trail).catch((err) => {
      if (err?.fatal || opts.signal?.aborted) throw err;
      return requestNode(lib, u, opts, extraHeaders, redirects, trail);
    });
  }
  return requestNode(lib, u, opts, extraHeaders, redirects, trail);
}

function requestNode(lib, u, opts, extraHeaders, redirects, trail) {
  const proxyAgent = opts.agent === undefined ? getProxyAgentFor(u, opts.proxy) : null;
  if (proxyAgent) {
    return requestHttp1(lib, u, { ...opts, agent: proxyAgent }, extraHeaders, undefined, redirects, trail);
  }
  const lookup = opts.lookup || dohLookup;

  if (canUseHttp2(u, opts)) {
    return requestHttp2(u, opts, extraHeaders, lookup, redirects, trail).catch((err) => {
      if (err?.fatal || opts.signal?.aborted) throw err;
      markH2Skip(u.origin);
      return requestHttp1(lib, u, opts, extraHeaders, lookup, redirects, trail);
    });
  }
  return requestHttp1(lib, u, opts, extraHeaders, lookup, redirects, trail);
}

function requestHttp1(lib, u, opts, extraHeaders, lookup, redirects, trail) {
  return new Promise((resolve, reject) => {
    const reqOpts = {
      method: opts.method || 'GET',
      headers: buildHeaders(opts, extraHeaders),
      agent: opts.agent !== undefined ? opts.agent : opts.ca ? undefined : agents[u.protocol],
      timeout: opts.timeout || 30000,
      highWaterMark: SOCKET_HWM,
    };
    if (lookup) reqOpts.lookup = lookup;
    if (opts.ca) reqOpts.ca = opts.ca;

    const req = lib.request(u, reqOpts, (res) => {
      if (req.socket?.remoteAddress) {
        const fam = net.isIP(req.socket.remoteAddress);
        if (fam) dnsResolver.reportFamilySuccess(fam);
      }
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        const nextUrl = new URL(res.headers.location, u);
        const crossOrigin = nextUrl.origin !== u.origin;
        const nextOpts = crossOrigin ? { ...opts, auth: null, authorization: '', cookies: '', extraHeaders: null } : opts;
        const nextExtra = crossOrigin
          ? Object.fromEntries(Object.entries(extraHeaders || {}).filter(([k]) => !/^(authorization|cookie|sec-fetch-site)$/i.test(k)))
          : extraHeaders;
        return resolve(request(nextUrl.toString(), nextOpts, nextExtra, redirects - 1, [...trail, { url: u.toString(), status: res.statusCode }]));
      }
      const body = maybeDecompress(res, opts.allowCompression);
      resolve({ res: body, url: u.toString(), req, httpVersion: res.httpVersion || '1.1', redirectChain: trail });
    });
    req.on('socket', (sock) => sock.setNoDelay?.(true));
    req.on('timeout', () => req.destroy(new Error('Connection timed out')));
    req.on('error', (err) => {
      reportSocketFailure(err);
      reject(formatNetworkError(err, u.toString()));
    });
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

const DIGEST_ALGOS = [
  ['sha-256', 'sha256', 32],
  ['sha256', 'sha256', 32],
  ['sha-512', 'sha512', 64],
  ['sha512', 'sha512', 64],
  ['sha-1', 'sha1', 20],
  ['sha1', 'sha1', 20],
  ['md5', 'md5', 16],
];

/**
 * Parse RFC 9530 `Repr-Digest`, RFC 3230 `Digest`, or `Content-MD5` headers into
 * `{ algorithm, hex }` for automatic post-download integrity verification.
 */
function parseServerDigest(headers = {}) {
  const repr = headers['repr-digest'] || headers['content-digest'] || '';
  if (repr) {
    for (const [token, algo, byteLen] of DIGEST_ALGOS) {
      const m = new RegExp(`(?:^|,)\\s*${token}\\s*=\\s*:([A-Za-z0-9+/=]+):`, 'i').exec(String(repr));
      if (!m) continue;
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length === byteLen) return { algorithm: algo, hex: buf.toString('hex') };
    }
  }
  const digest = headers.digest || '';
  if (digest) {
    for (const [token, algo, byteLen] of DIGEST_ALGOS) {
      const m = new RegExp(`(?:^|,)\\s*${token}\\s*=\\s*([A-Za-z0-9+/=]+)`, 'i').exec(String(digest));
      if (!m) continue;
      const buf = Buffer.from(m[1], 'base64');
      if (buf.length === byteLen) return { algorithm: algo, hex: buf.toString('hex') };
    }
  }
  const md5 = headers['content-md5'] || '';
  if (md5) {
    const buf = Buffer.from(String(md5).trim(), 'base64');
    if (buf.length === 16) return { algorithm: 'md5', hex: buf.toString('hex') };
  }
  return null;
}

const INSPECT_HEADERS = ['server', 'content-type', 'content-length', 'accept-ranges', 'etag', 'last-modified', 'content-disposition', 'cache-control', 'cf-ray', 'x-cache', 'content-encoding'];

function pickResponseHeaders(headers = {}) {
  const out = {};
  for (const k of INSPECT_HEADERS) {
    if (headers[k] != null && headers[k] !== '') out[k] = String(headers[k]).slice(0, 512);
  }
  return out;
}

// Ask the server about a URL: final URL, size, filename, resume support.
// Returns the open response so the caller may reuse it as the first connection.
async function probe(url, opts = {}) {
  const { res, url: finalUrl, req, httpVersion, redirectChain = [] } = await request(url, opts, { Range: 'bytes=0-' });
  if (res.statusCode >= 400) {
    res.resume();
    const waf = detectWafBlock(res.statusCode, res.headers);
    const err = new Error(waf ? `Blocked by site protection (HTTP ${res.statusCode}) — try Download via Browser` : `HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim());
    err.statusCode = res.statusCode;
    if (waf) {
      err.wafBlocked = true;
      err.fatal = true;
    }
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
    httpVersion: httpVersion || '1.1',
    redirectChain,
    responseHeaders: pickResponseHeaders(res.headers),
    size,
    resumable: !!range && range.start === 0 && size > 0,
    // Validators for If-Range: a resume must not stitch bytes of two versions together.
    etag: res.headers.etag || '',
    lastModified: res.headers['last-modified'] || '',
    serverDigest: parseServerDigest(res.headers),
    filename: sanitizeFilename(name),
    mime: (res.headers['content-type'] || '').split(';')[0].trim(),
  };
}

// Lightweight metadata probe for UI dialogs: tries HEAD first to avoid transferring
// body bytes, then falls back to GET Range: bytes=0- when HEAD is rejected or incomplete.
async function probeMeta(url, opts = {}) {
  try {
    const { res, url: finalUrl, httpVersion, redirectChain = [] } = await request(url, { ...opts, method: 'HEAD' });
    res.resume();
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const size = res.headers['content-length'] ? +res.headers['content-length'] : -1;
      const acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase();
      if (size > 0 || acceptRanges === 'bytes' || res.headers['content-disposition']) {
        const name =
          filenameFromDisposition(res.headers['content-disposition']) || filenameFromUrl(finalUrl) || filenameFromUrl(url);
        return {
          finalUrl,
          httpVersion: httpVersion || '1.1',
          redirectChain,
          responseHeaders: pickResponseHeaders(res.headers),
          size,
          resumable: acceptRanges === 'bytes' && size > 0,
          etag: res.headers.etag || '',
          lastModified: res.headers['last-modified'] || '',
          serverDigest: parseServerDigest(res.headers),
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
  buildHeaders,
  configureDns,
  getDnsConfig,
  configureHttp,
  getHttpConfig,
  getProxyUrlFor,
  closeHttp2Sessions,
  resetAgents,
  formatNetworkError,
  detectWafBlock,
  parseContentRange,
  parseServerDigest,
  filenameFromDisposition,
  filenameFromUrl,
  sanitizeFilename,
  DEFAULT_UA,
};
