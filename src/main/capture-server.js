'use strict';

const http = require('node:http');

const MAX_BODY = 4 * 1024 * 1024;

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
  ]) {
    const v = text(body[key], max);
    if (v) out[key] = v;
  }
  if (Number.isFinite(body.size) && body.size > 0) out.size = Math.floor(body.size);
  return out;
}

/** The "download all links" payload: links, per-site cookies and the page it came from. */
function sanitizeLinks(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('JSON object required');
  const links = (Array.isArray(body.links) ? body.links : [])
    .slice(0, 5000)
    .filter((l) => l && typeof l.url === 'string')
    .map((l) => ({ url: l.url.slice(0, 8192), text: text(l.text, 200) }));
  const cookieMap = {};
  if (body.cookieMap && typeof body.cookieMap === 'object') {
    for (const [host, value] of Object.entries(body.cookieMap).slice(0, 100)) {
      if (host !== '__proto__' && typeof value === 'string') cookieMap[host.slice(0, 255)] = value.slice(0, 65536);
    }
  }
  return {
    links,
    cookieMap,
    referer: text(body.referer, 8192),
    title: text(body.title, 500),
    userAgent: text(body.userAgent, 512),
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
 * handlers: { ping(): object, add(item): Promise<object>, links(payload): Promise<object> }
 */
function startCaptureServer(port, handlers, onError) {
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const send = (code, body) => {
      const headers = { 'Content-Type': 'application/json' };
      if (origin && originAllowed(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Headers'] = 'Content-Type';
        headers['Access-Control-Allow-Methods'] = 'GET, POST';
      }
      res.writeHead(code, headers);
      res.end(JSON.stringify(body));
    };

    if (!hostAllowed(req.headers.host, server.address()?.port)) return send(403, { error: 'forbidden' });
    if (!originAllowed(origin)) return send(403, { error: 'forbidden' });
    if (req.method === 'OPTIONS') return send(204, {});

    try {
      if (req.method === 'GET' && req.url === '/ping') return send(200, handlers.ping());
      if (req.method === 'POST' && !/application\/json/i.test(req.headers['content-type'] || '')) {
        return send(415, { error: 'JSON required' });
      }
      if (req.method === 'POST' && req.url === '/add') return send(200, await handlers.add(sanitizeAddItem(await readJson(req))));
      if (req.method === 'POST' && req.url === '/links') return send(200, await handlers.links(sanitizeLinks(await readJson(req))));
      if (req.method === 'POST' && req.url === '/media') return send(200, await handlers.media(await readJson(req)));
      if (req.method === 'POST' && req.url === '/skip-site' && handlers.skipSite) {
        return send(200, await handlers.skipSite(sanitizeSkipSite(await readJson(req))));
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(400, { error: err.message });
    }
  });
  // A stalled local client must not hold a connection (and its buffers) forever.
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.on('error', onError);
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = { startCaptureServer, originAllowed, hostAllowed, sanitizeAddItem, sanitizeLinks, sanitizeSkipSite };
