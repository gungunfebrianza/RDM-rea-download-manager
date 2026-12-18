'use strict';

// Zero-dependency HTTP/HTTPS CONNECT & SOCKS5 (RFC 1928 / RFC 1929) proxy transport
// plus NO_PROXY matching and system-environment proxy resolution.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

function normalizeProxyConfig(cfg = {}) {
  const mode = String(cfg.mode || 'none').trim().toLowerCase();
  return {
    mode: ['none', 'system', 'http', 'https', 'socks5'].includes(mode) ? mode : 'none',
    host: String(cfg.host || '').trim(),
    port: Math.max(0, Math.min(65535, Math.floor(Number(cfg.port) || 0))),
    user: String(cfg.user || ''),
    pass: String(cfg.pass || ''),
    noProxy: String(cfg.noProxy || 'localhost,127.0.0.1,::1').trim(),
  };
}

function shouldBypassProxy(hostname, noProxyList = '') {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  const entries = String(noProxyList || '')
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const pat of entries) {
    if (pat === '*') return true;
    const clean = pat.replace(/^\*\./, '.');
    if (clean.startsWith('.')) {
      if (host === clean.slice(1) || host.endsWith(clean)) return true;
    } else if (host === clean || host.endsWith('.' + clean)) {
      return true;
    }
  }
  return false;
}

function parseProxyUrl(raw) {
  if (!raw) return null;
  try {
    const str = /^[a-z0-9+.-]+:\/\//i.test(raw) ? raw : `http://${raw}`;
    const u = new URL(str);
    const proto = u.protocol.replace(/:$/, '').toLowerCase();
    const scheme = proto === 'socks5h' || proto === 'socks' ? 'socks5' : proto;
    if (!['http', 'https', 'socks5'].includes(scheme)) return null;
    const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : scheme === 'socks5' ? 1080 : 8080;
    return {
      scheme,
      host: u.hostname,
      port,
      user: u.username ? decodeURIComponent(u.username) : '',
      pass: u.password ? decodeURIComponent(u.password) : '',
      href: u.href,
    };
  } catch {
    return null;
  }
}

/** Resolve effective proxy descriptor { scheme, host, port, user, pass, href } for a target URL, or null. */
function resolveProxyForUrl(targetUrl, config = {}, env = process.env) {
  const cfg = normalizeProxyConfig(config);
  if (cfg.mode === 'none') return null;
  let u;
  try {
    u = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  } catch {
    return null;
  }
  const noProxy = cfg.mode === 'system' ? env.NO_PROXY || env.no_proxy || cfg.noProxy : cfg.noProxy;
  if (shouldBypassProxy(u.hostname, noProxy)) return null;

  if (cfg.mode === 'system') {
    const raw =
      u.protocol === 'https:'
        ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || ''
        : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '';
    return parseProxyUrl(raw);
  }
  if (!cfg.host || !cfg.port) return null;
  const auth = cfg.user ? `${encodeURIComponent(cfg.user)}:${encodeURIComponent(cfg.pass)}@` : '';
  const href = `${cfg.mode}://${auth}${cfg.host}:${cfg.port}`;
  return { scheme: cfg.mode, host: cfg.host, port: cfg.port, user: cfg.user, pass: cfg.pass, href };
}

function createSocketReader(sock) {
  let buf = Buffer.alloc(0);
  let waiting = null;
  let closedErr = null;
  const onData = (c) => {
    buf = buf.length ? Buffer.concat([buf, c], buf.length + c.length) : c;
    if (waiting && buf.length >= waiting.n) {
      const w = waiting;
      waiting = null;
      const head = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(head);
    }
  };
  const onFail = (err) => {
    closedErr = err || new Error('Proxy connection closed during handshake');
    if (waiting) {
      const w = waiting;
      waiting = null;
      w.reject(closedErr);
    }
  };
  sock.on('data', onData);
  sock.once('error', onFail);
  sock.once('close', () => onFail());
  return {
    readExact(n) {
      if (buf.length >= n) {
        const head = buf.subarray(0, n);
        buf = buf.subarray(n);
        return Promise.resolve(head);
      }
      if (closedErr) return Promise.reject(closedErr);
      return new Promise((resolve, reject) => {
        waiting = { n, resolve, reject };
      });
    },
    detach() {
      sock.off('data', onData);
      sock.off('error', onFail);
      if (buf.length) {
        sock.pause();
        sock.unshift(buf);
        buf = Buffer.alloc(0);
      }
    },
  };
}

/** Establish a raw TCP tunnel through a SOCKS5 proxy (supports no-auth & username/password, remote DNS). */
async function connectSocks5(proxy, targetHost, targetPort, timeout = 15000) {
  const sock = net.connect({ host: proxy.host, port: proxy.port });
  sock.setNoDelay(true);
  sock.setTimeout(timeout, () => sock.destroy(new Error('SOCKS5 proxy timed out')));
  await new Promise((resolve, reject) => {
    sock.once('connect', resolve);
    sock.once('error', reject);
  });
  const reader = createSocketReader(sock);
  try {
    const hasAuth = !!proxy.user;
    const methods = hasAuth ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
    const greet = await reader.readExact(2);
    if (greet[0] !== 0x05) throw new Error('Invalid SOCKS5 server response');
    if (greet[1] === 0xff) throw new Error('SOCKS5 proxy rejected authentication methods');
    if (greet[1] === 0x02) {
      const uBuf = Buffer.from(proxy.user, 'utf8');
      const pBuf = Buffer.from(proxy.pass || '', 'utf8');
      if (uBuf.length > 255 || pBuf.length > 255) throw new Error('SOCKS5 credentials too long');
      sock.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
      const authRes = await reader.readExact(2);
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 proxy authentication failed');
    } else if (greet[1] !== 0x00) {
      throw new Error(`Unsupported SOCKS5 auth method: ${greet[1]}`);
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) throw new Error('Target hostname too long for SOCKS5');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    // ATYP=0x03 (domain name) so DNS resolves at the proxy, preventing DNS leaks.
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
    const rep = await reader.readExact(4);
    if (rep[0] !== 0x05 || rep[1] !== 0x00) throw new Error(`SOCKS5 connect failed (code ${rep[1]})`);
    const atyp = rep[3];
    if (atyp === 0x01) await reader.readExact(4 + 2);
    else if (atyp === 0x04) await reader.readExact(16 + 2);
    else if (atyp === 0x03) {
      const len = (await reader.readExact(1))[0];
      await reader.readExact(len + 2);
    }
    reader.detach();
    sock.setTimeout(0);
    return sock;
  } catch (err) {
    reader.detach();
    sock.destroy();
    throw err;
  }
}

/** Establish an HTTP CONNECT tunnel through an HTTP/HTTPS proxy. */
function connectHttpTunnel(proxy, targetHost, targetPort, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const lib = proxy.scheme === 'https' ? https : http;
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (proxy.user) {
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${proxy.user}:${proxy.pass || ''}`).toString('base64');
    }
    const req = lib.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout,
    });
    req.on('connect', (res, sock, head) => {
      if (res.statusCode !== 200) {
        sock.destroy();
        return reject(new Error(`Proxy CONNECT failed (HTTP ${res.statusCode})`));
      }
      sock.setNoDelay?.(true);
      if (head && head.length) sock.unshift(head);
      resolve(sock);
    });
    req.on('timeout', () => req.destroy(new Error('Proxy CONNECT timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** Build a Node.js http.Agent / https.Agent routed through `proxy` for a given target protocol. */
function createProxyAgent(proxy, targetProtocol) {
  const isHttps = targetProtocol === 'https:';
  if (proxy.scheme === 'socks5') {
    const Base = isHttps ? https.Agent : http.Agent;
    class SocksAgent extends Base {
      createConnection(options, cb) {
        const host = options.servername || options.host || options.hostname;
        const port = Number(options.port) || (isHttps ? 443 : 80);
        connectSocks5(proxy, host, port, options.timeout || 15000).then(
          (sock) => {
            if (!isHttps) return cb(null, sock);
            const tlsSock = tls.connect({
              socket: sock,
              servername: net.isIP(host) ? undefined : host,
              ca: options.ca,
              rejectUnauthorized: options.rejectUnauthorized !== false,
            });
            cb(null, tlsSock);
          },
          (err) => cb(err)
        );
      }
    }
    return new SocksAgent({ keepAlive: false });
  }

  // HTTP / HTTPS proxy: use CONNECT tunnel for HTTPS targets, or direct proxy forwarding for HTTP.
  if (isHttps) {
    class HttpConnectAgent extends https.Agent {
      createConnection(options, cb) {
        const host = options.servername || options.host || options.hostname;
        const port = Number(options.port) || 443;
        connectHttpTunnel(proxy, host, port, options.timeout || 15000).then(
          (sock) => {
            const tlsSock = tls.connect({
              socket: sock,
              servername: net.isIP(host) ? undefined : host,
              ca: options.ca,
              rejectUnauthorized: options.rejectUnauthorized !== false,
            });
            cb(null, tlsSock);
          },
          (err) => cb(err)
        );
      }
    }
    return new HttpConnectAgent({ keepAlive: false });
  }

  // Plain HTTP target over HTTP/HTTPS proxy: CONNECT tunnel also works cleanly and supports Range requests.
  class HttpProxyAgent extends http.Agent {
    createConnection(options, cb) {
      const host = options.host || options.hostname;
      const port = Number(options.port) || 80;
      connectHttpTunnel(proxy, host, port, options.timeout || 15000).then(
        (sock) => cb(null, sock),
        (err) => cb(err)
      );
    }
  }
  return new HttpProxyAgent({ keepAlive: false });
}

module.exports = {
  normalizeProxyConfig,
  shouldBypassProxy,
  parseProxyUrl,
  resolveProxyForUrl,
  createProxyAgent,
  connectSocks5,
  connectHttpTunnel,
};
