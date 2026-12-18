'use strict';

const http = require('node:http');
const { ERR, CodedError } = require('./errors');
const {
  PROTOCOL,
  MIN_EXTENSION_PROTOCOL,
  ACTIONS: ACTION_LIST,
  APP_ACTIONS: APP_ACTION_LIST,
  QUALITIES: QUALITY_LIST,
  SAFE_CLIENT_HEADERS,
  parseExpectedChecksum,
  normalizeSiteProfile,
} = require('../shared/bridge-contract');

const MAX_BODY = 4 * 1024 * 1024;
const MAX_LINKS = 10000;
const SAFE_HEADER_SET = new Set(SAFE_CLIENT_HEADERS);

// Only our browser extension may talk to the app. Web pages always send an
// Origin header on cross-origin POSTs, so they are rejected here; the JSON
// content type also forces a CORS preflight that we refuse for them.
function originAllowed(origin) {
  if (!origin) return true; // local tools such as curl
  return /^(chrome|moz|edge)-extension:\/\//i.test(origin);
}

// DNS rebinding: a web page can point its own name at 127.0.0.1 and then read
// answers as "same origin" with no Origin header. The Host header still names
// the attacker's domain, so only our own loopback addresses are served.
function hostAllowed(host, port) {
  const h = String(host || '').toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Keep only the fields a browser hand-off may set; it must not choose folders, queues or logins. */
function sanitizeAddItem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const url = text(body.url, 8192).trim();
  if (!url) throw new Error('url required');
  const out = { url };
  for (const [key, max] of [
    ['referer', 8192],
    ['cookies', 65536],
    ['userAgent', 512],
    ['filename', 260],
    ['mime', 200],
    ['pageUrl', 8192],
  ]) {
    const v = text(body[key], max);
    if (v) out[key] = v;
  }
  // The browser's own login header for this site (Bearer or Basic); nothing else.
  const authz = text(body.authorization, 8192);
  if (/^(Bearer|Basic) [\x21-\x7e]+$/.test(authz)) out.authorization = authz;
  if (Number.isFinite(body.size) && body.size > 0) out.size = Math.floor(body.size);
  if (body.ask === true) out.ask = true; // show the file info dialog for this one
  if (body.force === true) out.force = true; // add even if the address is already in the list
  const csum = parseExpectedChecksum(body.expectedChecksum);
  if (csum) out.expectedChecksum = csum;
  if (body.extraHeaders && typeof body.extraHeaders === 'object' && !Array.isArray(body.extraHeaders)) {
    const clean = {};
    for (const [k, v] of Object.entries(body.extraHeaders)) {
      const lk = String(k || '').toLowerCase();
      if (SAFE_HEADER_SET.has(lk) && typeof v === 'string' && v.trim()) clean[lk] = v.trim().slice(0, 512);
    }
    if (Object.keys(clean).length) out.extraHeaders = clean;
  }
  return out;
}

const ACTIONS = new Set(ACTION_LIST);

/** A row button in the extension popup: { id, action }. */
function sanitizeControl(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const id = text(body.id, 64);
  if (!/^[0-9a-f-]{8,64}$/i.test(id)) throw new Error('Valid id required');
  if (!ACTIONS.has(body.action)) throw new Error('Unknown action');
  return { id, action: body.action };
}

const APP_ACTIONS = new Set(APP_ACTION_LIST);

/** Global app control from the extension popup: focus window, pause/resume all, or temporary throttle. */
function sanitizeAppAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  if (!APP_ACTIONS.has(body.action)) throw new Error('Unknown action');
  const out = { action: body.action };
  if (body.action === 'throttle') {
    out.limitKB = Math.max(0, Math.min(1024 * 1024, Math.floor(Number(body.limitKB) || 0)));
    out.durationMin = Math.max(0, Math.min(1440, Math.floor(Number(body.durationMin) || 0)));
  }
  return out;
}

/** A fresh address for a download whose link expired: { id, url, cookies?, referer?, authorization? }. */
function sanitizeRefresh(body) {
  const { url, ...rest } = sanitizeAddItem(body);
  const id = text(body.id, 64);
  if (!/^[0-9a-f-]{8,64}$/i.test(id)) throw new Error('Valid id required');
  if (!/^https?:\/\//i.test(url)) throw new Error('http(s) url required');
  return { id, url, cookies: rest.cookies || '', referer: rest.referer, userAgent: rest.userAgent, authorization: rest.authorization || '' };
}

const QUALITIES = new Set(QUALITY_LIST);

/** Sanitize a site profiles import payload: { profiles: [...] }. */
function sanitizeProfiles(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const list = Array.isArray(body.profiles) ? body.profiles : [];
  return { profiles: list.slice(0, 500).map(normalizeSiteProfile).filter(Boolean) };
}

/** A per-site rule set from the popup: { host, queueId, quality, maxConnections?, maxConcurrent?, captureExts?, remove }. */
function sanitizeSiteRule(body) {
  const { host } = sanitizeSkipSite({ host: body?.host, skip: false });
  if (body.remove === true) return { host, remove: true };
  const queueId = text(body.queueId, 64);
  const quality = QUALITIES.has(body.quality) ? body.quality : '';
  const out = { host, queueId, quality, remove: false };
  if (body.maxConnections !== undefined) {
    out.maxConnections = Math.max(0, Math.min(32, Math.floor(Number(body.maxConnections) || 0)));
  }
  if (body.maxConcurrent !== undefined) {
    out.maxConcurrent = Math.max(0, Math.min(16, Math.floor(Number(body.maxConcurrent) || 0)));
  }
  if (Array.isArray(body.captureExts)) {
    out.captureExts = [...new Set(body.captureExts.map((x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean))].slice(0, 40);
  }
  if (typeof body.category === 'string') {
    out.category = text(body.category, 64).trim();
  }
  return out;
}

/** Parse the extension's version header ("0.3.0; protocol=2"). */
function extensionInfo(header) {
  const m = /^\s*([\w.+-]{1,40})\s*(?:;\s*protocol=(\d{1,4}))?/.exec(String(header || ''));
  return m ? { version: m[1], protocol: m[2] ? +m[2] : 1 } : { version: '', protocol: 1 };
}

/** The "download all links" payload: links, per-site cookies and the page it came from. */
function sanitizeLinks(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const links = (Array.isArray(body.links) ? body.links : [])
    .slice(0, MAX_LINKS)
    .filter((l) => l && typeof l.url === 'string')
    .map((l) => ({ url: l.url.slice(0, 8192), text: text(l.text, 200) }));
  const cookieMap = {};
  if (body.cookieMap && typeof body.cookieMap === 'object') {
    for (const [host, value] of Object.entries(body.cookieMap).slice(0, 100)) {
      if (host !== '__proto__' && typeof value === 'string') cookieMap[host.slice(0, 255)] = value.slice(0, 65536);
    }
  }
  const authz = text(body.authorization, 8192);
  const validAuth = /^(Bearer|Basic) [\x21-\x7e]+$/.test(authz) ? authz : '';
  return {
    links,
    cookieMap,
    referer: text(body.referer, 8192),
    title: text(body.title, 500),
    userAgent: text(body.userAgent, 512),
    ...(validAuth ? { authorization: validAuth } : {}),
    ...(text(body.queueId, 64) ? { queueId: text(body.queueId, 64) } : {}),
    ...(body.direct === true ? { direct: true } : {}),
    ...(body.startNow === true ? { startNow: true } : {}),
  };
}

/** Sanitize a per-site skip toggle payload from the extension popup. */
function sanitizeSkipSite(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const host = text(body.host, 255).trim().toLowerCase();
  if (!host || !/^[a-z0-9.*-]+$/.test(host)) throw new Error('Valid host required');
  return { host, skip: !!body.skip };
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

/**
 * handlers: {
 *   ping({ paired, extension }): object,
 *   add(item), links(payload), media(payload), skipSite?(p), downloads?(), control?(p),
 *   refresh?(p), siteRule?(p): Promise<object>
 * }
 * options.pairing: a Pairing (see pairing.js). With one, every route except
 *   /ping and /pair/* needs "Authorization: Bearer <token>"; without one
 *   (tests, older setups) only the Origin and Host checks apply.
 */
function startCaptureServer(port, handlers, onError, { pairing = null } = {}) {
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const send = (code, body) => {
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
      if (origin && originAllowed(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Rea-Extension';
        headers['Access-Control-Allow-Methods'] = 'GET, POST';
      }
      res.writeHead(code, headers);
      res.end(code === 204 ? undefined : JSON.stringify(body));
    };
    // Every refusal names its code (errors.js): the extension acts on the code.
    const fail = (status, code, message, extra = {}) => send(status, { error: message, code, ...extra });

    if (!hostAllowed(req.headers.host, server.address()?.port)) return fail(403, ERR.FORBIDDEN, 'forbidden');
    if (!originAllowed(origin)) return fail(403, ERR.FORBIDDEN, 'forbidden');
    if (req.method === 'OPTIONS') return send(204, {});

    const extension = extensionInfo(req.headers['x-rea-extension']);
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
    const browser = pairing ? pairing.check(bearer) : null;
    const authorized = !pairing || !!browser;
    const [pathname, query = ''] = String(req.url).split('?');
    const route = `${req.method} ${pathname}`;

    try {
      if (route === 'GET /ping') {
        if (browser) pairing.touch(browser, extension.version);
        return send(200, {
          ...handlers.ping({ paired: authorized, extension }),
          protocol: PROTOCOL,
          minExtensionProtocol: MIN_EXTENSION_PROTOCOL,
          paired: authorized,
          pairingRequired: !!pairing,
        });
      }
      if (req.method === 'POST' && !/application\/json/i.test(req.headers['content-type'] || '')) {
        return fail(415, ERR.JSON_REQUIRED, 'JSON required');
      }
      // Pairing needs no token: the request id, known only to the browser that
      // asked, is what ties these calls together.
      if (pairing && /^POST \/pair\//.test(route)) {
        const body = await readJson(req);
        const id = text(body?.requestId, 64);
        switch (route) {
          case 'POST /pair/request':
            return send(200, pairing.request(text(body?.name, 80)));
          case 'POST /pair/confirm':
            return send(200, { token: pairing.confirm(id, text(body?.code, 12), extension.version) });
          case 'POST /pair/status':
            return send(200, pairing.status(id, extension.version));
          case 'POST /pair/cancel':
            pairing.cancel(id);
            return send(200, {});
        }
        return fail(404, ERR.NOT_FOUND, 'not found');
      }
      if (!authorized) return fail(401, ERR.NOT_PAIRED, 'not paired', { pairingRequired: true });
      if (browser) pairing.touch(browser, extension.version);
      if (extension.protocol < MIN_EXTENSION_PROTOCOL && pairing) {
        return fail(426, ERR.EXT_TOO_OLD, 'Update the Rea DM browser extension', { protocol: PROTOCOL });
      }

      const call = async (name, sanitize) => {
        if (!handlers[name]) return fail(404, ERR.NOT_FOUND, 'not found');
        const body = await readJson(req);
        return send(200, await handlers[name](sanitize ? sanitize(body) : body));
      };
      // Every route awaits inside this try, so a handler error becomes a 400 answer, never a hung request.
      switch (route) {
        case 'GET /downloads': {
          if (!handlers.downloads) return fail(404, ERR.NOT_FOUND, 'not found');
          const q = new URLSearchParams(query);
          const gone = new AbortController(); // the browser stopped waiting: let the long poll go
          res.once('close', () => gone.abort());
          const since = q.has('since') ? Number(q.get('since')) : NaN;
          const wait = Number(q.get('wait') || 0);
          return send(200, await handlers.downloads({ since: Number.isSafeInteger(since) ? since : undefined, wait: Number.isFinite(wait) ? wait : 0, signal: gone.signal }));
        }
        case 'GET /events': {
          if (!handlers.events) return fail(404, ERR.NOT_FOUND, 'not found');
          const sseHeaders = {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store',
            Connection: 'keep-alive',
          };
          if (origin && originAllowed(origin)) sseHeaders['Access-Control-Allow-Origin'] = origin;
          req.setTimeout(0);
          res.setTimeout(0);
          res.writeHead(200, sseHeaders);
          res.flushHeaders?.();
          return await handlers.events({ req, res });
        }
        case 'GET /profiles': {
          if (!handlers.getProfiles) return fail(404, ERR.NOT_FOUND, 'not found');
          return send(200, await handlers.getProfiles());
        }
        case 'POST /profiles':
          return await call('importProfiles', sanitizeProfiles);
        case 'POST /add':
          return await call('add', sanitizeAddItem);
        case 'POST /links':
          return await call('links', sanitizeLinks);
        case 'POST /media':
          return await call('media');
        case 'POST /skip-site':
          return await call('skipSite', sanitizeSkipSite);
        case 'POST /control':
          return await call('control', sanitizeControl);
        case 'POST /refresh':
          return await call('refresh', sanitizeRefresh);
        case 'POST /site-rule':
          return await call('siteRule', sanitizeSiteRule);
        case 'POST /app':
          return await call('appAction', sanitizeAppAction);
      }
      fail(404, ERR.NOT_FOUND, 'not found');
    } catch (err) {
      if (err instanceof CodedError) {
        const status = err.code === ERR.PAIR_WRONG_CODE || err.code === ERR.PAIR_TOO_MANY ? 403 : 410;
        return fail(status, err.code, err.message, err.extra);
      }
      fail(400, ERR.BAD_REQUEST, err.message);
    }
  });
  // A stalled local client must not hold a connection (and its buffers) forever.
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.on('error', onError);
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = {
  startCaptureServer,
  originAllowed,
  hostAllowed,
  sanitizeAddItem,
  sanitizeLinks,
  sanitizeSkipSite,
  sanitizeControl,
  sanitizeAppAction,
  sanitizeRefresh,
  sanitizeSiteRule,
  sanitizeProfiles,
  extensionInfo,
  PROTOCOL,
  MIN_EXTENSION_PROTOCOL,
  MAX_LINKS,
};
