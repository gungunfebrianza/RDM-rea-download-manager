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

    if (!originAllowed(origin)) return send(403, { error: 'forbidden' });
    if (req.method === 'OPTIONS') return send(204, {});

    try {
      if (req.method === 'GET' && req.url === '/ping') return send(200, handlers.ping());
      if (req.method === 'POST' && !/application\/json/i.test(req.headers['content-type'] || '')) {
        return send(415, { error: 'JSON required' });
      }
      if (req.method === 'POST' && req.url === '/add') return send(200, await handlers.add(await readJson(req)));
      if (req.method === 'POST' && req.url === '/links') return send(200, await handlers.links(await readJson(req)));
      if (req.method === 'POST' && req.url === '/media') return send(200, await handlers.media(await readJson(req)));
      send(404, { error: 'not found' });
    } catch (err) {
      send(400, { error: err.message });
    }
  });
  server.on('error', onError);
  server.listen(port, '127.0.0.1');
  return server;
}

module.exports = { startCaptureServer, originAllowed };
