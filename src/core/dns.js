'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const net = require('node:net');
const { domainToASCII } = require('node:url');

// Preset DNS-over-HTTPS providers use IP literals so connecting to the resolver
// itself does not depend on the OS DNS server.
const DOH_PROVIDERS = Object.freeze({
  cloudflare: 'https://1.1.1.1/dns-query',
  google: 'https://8.8.8.8/dns-query',
  quad9: 'https://9.9.9.9/dns-query',
});

const QTYPE_A = 1;
const QTYPE_AAAA = 28;
const QCLASS_IN = 1;
const MIN_TTL_MS = 30 * 1000;
const NEGATIVE_TTL_MS = 20 * 1000;
const MAX_TTL_MS = 3600 * 1000;
const STALE_GRACE_MS = 60 * 1000;
const FAMILY_PENALTY_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;
const MAX_DOH_RESPONSE_BYTES = 65536;
const DOH_TIMEOUT_MS = 5000;
const HAPPY_EYEBALLS_GRACE_MS = 50;
const DOH_H2_IDLE_MS = 60 * 1000;

let dohAgents = makeDohAgents();
const dohH2Sessions = new Map(); // origin -> { session, idleTimer, active }
const dohH2Inflight = new Map(); // origin -> Promise
const dohH2Skip = new Map(); // origin -> expiresAt

function makeDohAgents() {
  return {
    'http:': new http.Agent({ keepAlive: true, maxSockets: 8 }),
    'https:': new https.Agent({ keepAlive: true, maxSockets: 8, maxCachedSessions: 32 }),
  };
}

function closeDohH2Sessions() {
  for (const entry of dohH2Sessions.values()) {
    clearTimeout(entry.idleTimer);
    try {
      entry.session.close();
    } catch {} // best-effort DoH HTTP/2 shutdown
  }
  dohH2Sessions.clear();
  dohH2Inflight.clear();
  dohH2Skip.clear();
}

function destroyDohAgents() {
  dohAgents['http:'].destroy();
  dohAgents['https:'].destroy();
  dohAgents = makeDohAgents();
  closeDohH2Sessions();
}

function isLocalHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (net.isIP(host) !== 0) return true;
  if (host === 'localhost') return true;
  if (!host.includes('.')) return true;
  return (
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.internal')
  );
}

/** Validate a custom DoH endpoint URL; returns normalized href or throws. */
function normalizeDohUrl(raw, { allowHttp = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('DNS over HTTPS URL is empty');
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new Error(`Invalid DNS over HTTPS URL: ${text}`);
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) {
    throw new Error('DNS over HTTPS URL must start with https://');
  }
  return u.href;
}

/** Resolve active DoH endpoint from settings, or null for system DNS. */
function resolveDohEndpoint(config = {}, { allowHttp = false } = {}) {
  const mode = String(config.mode || 'system').trim().toLowerCase();
  if (mode === 'system' || !mode) return null;
  if (Object.hasOwn(DOH_PROVIDERS, mode)) return DOH_PROVIDERS[mode];
  if (mode === 'custom') {
    const raw = String(config.customUrl || '').trim();
    if (!raw) return null;
    return normalizeDohUrl(raw, { allowHttp });
  }
  // Allow passing a direct endpoint URL in tests or config.
  if (/^https?:\/\//i.test(mode)) return normalizeDohUrl(mode, { allowHttp });
  return null;
}

// ---------- RFC 1035 / RFC 8484 wire format ----------

function encodeDnsQuery(hostname, qtype = QTYPE_A) {
  const ascii = domainToASCII(String(hostname || '').trim().replace(/\.$/, ''));
  if (!ascii) throw new Error(`Invalid hostname: ${hostname}`);
  const labels = ascii.split('.');
  const labelBufs = [];
  let qnameLen = 1; // terminating 0 byte
  for (const label of labels) {
    if (!label.length || label.length > 63) throw new Error(`Invalid DNS label in ${hostname}`);
    const b = Buffer.from(label, 'ascii');
    labelBufs.push(b);
    qnameLen += 1 + b.length;
  }
  if (qnameLen > 255) throw new Error(`Hostname too long: ${hostname}`);

  const buf = Buffer.alloc(12 + qnameLen + 4);
  // Header: ID=0 (RFC 8484 cache-friendly), RD=1 (0x0100), QDCOUNT=1
  buf.writeUInt16BE(0, 0);
  buf.writeUInt16BE(0x0100, 2);
  buf.writeUInt16BE(1, 4);
  buf.writeUInt16BE(0, 6);
  buf.writeUInt16BE(0, 8);
  buf.writeUInt16BE(0, 10);

  let off = 12;
  for (const b of labelBufs) {
    buf[off++] = b.length;
    b.copy(buf, off);
    off += b.length;
  }
  buf[off++] = 0;
  buf.writeUInt16BE(qtype, off);
  buf.writeUInt16BE(QCLASS_IN, off + 2);
  return buf;
}

function skipDnsName(buf, offset) {
  let off = offset;
  let steps = 0;
  while (off < buf.length) {
    if (++steps > 128) throw new Error('Malformed DNS name (loop)');
    const len = buf[off];
    if (len === 0) return off + 1;
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= buf.length) throw new Error('Truncated DNS name pointer');
      return off + 2;
    }
    if ((len & 0xc0) !== 0) throw new Error('Unsupported DNS label type');
    off += 1 + len;
    if (off > buf.length) throw new Error('Truncated DNS label');
  }
  throw new Error('Unterminated DNS name');
}

function formatIPv6(buf, offset) {
  const parts = [];
  for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(offset + i * 2).toString(16));
  // Compress longest run of >= 2 zero groups per RFC 5952.
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (parts[i] === '0') {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen >= 2) {
    const head = parts.slice(0, bestStart).join(':');
    const tail = parts.slice(bestStart + bestLen).join(':');
    return `${head}::${tail}`;
  }
  return parts.join(':');
}

function decodeDnsResponse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) throw new Error('Truncated DNS response');
  const flags = buf.readUInt16BE(2);
  const rcode = flags & 0x0f;
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);

  let off = 12;
  for (let i = 0; i < qdcount; i++) {
    off = skipDnsName(buf, off);
    if (off + 4 > buf.length) throw new Error('Truncated DNS question');
    off += 4;
  }

  const records = [];
  for (let i = 0; i < ancount; i++) {
    off = skipDnsName(buf, off);
    if (off + 10 > buf.length) throw new Error('Truncated DNS answer');
    const type = buf.readUInt16BE(off);
    const cls = buf.readUInt16BE(off + 2);
    const ttl = buf.readUInt32BE(off + 4);
    const rdlen = buf.readUInt16BE(off + 8);
    off += 10;
    if (off + rdlen > buf.length) throw new Error('Truncated DNS record data');

    if (cls === QCLASS_IN) {
      if (type === QTYPE_A && rdlen === 4) {
        const address = `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`;
        records.push({ address, family: 4, ttl });
      } else if (type === QTYPE_AAAA && rdlen === 16) {
        const address = formatIPv6(buf, off);
        records.push({ address, family: 6, ttl });
      }
    }
    off += rdlen;
  }

  return { rcode, records };
}

// ---------- DoH transport & caching ----------

function armDohH2Idle(origin, entry) {
  clearTimeout(entry.idleTimer);
  if (entry.active > 0) return;
  entry.idleTimer = setTimeout(() => {
    if (dohH2Sessions.get(origin) === entry && entry.active <= 0) {
      dohH2Sessions.delete(origin);
      try {
        entry.session.close();
      } catch {} // idle DoH HTTP/2 session cleanup
    }
  }, DOH_H2_IDLE_MS);
  entry.idleTimer.unref?.();
}

function getDohH2Session(u, opts) {
  const origin = u.origin;
  const existing = dohH2Sessions.get(origin);
  if (existing && !existing.session.destroyed && !existing.session.closed) {
    return Promise.resolve(existing);
  }
  let pending = dohH2Inflight.get(origin);
  if (pending) return pending;
  pending = new Promise((resolve, reject) => {
    const connectOpts = { ALPNProtocols: ['h2', 'http/1.1'] };
    if (opts.ca) connectOpts.ca = opts.ca;
    const session = http2.connect(origin, connectOpts);
    session.unref?.();
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        session.destroy();
        reject(new Error('DoH H2 connect timed out'));
      }
    }, Math.min(opts.timeout || DOH_TIMEOUT_MS, 5000));
    timer.unref?.();
    const drop = () => {
      const cur = dohH2Sessions.get(origin);
      if (cur && cur.session === session) {
        clearTimeout(cur.idleTimer);
        dohH2Sessions.delete(origin);
      }
    };
    session.once('connect', (_sess, socket) => {
      clearTimeout(timer);
      socket?.setNoDelay?.(true);
      if (settled) return;
      settled = true;
      if (socket?.alpnProtocol && socket.alpnProtocol !== 'h2') {
        dohH2Skip.set(origin, Date.now() + 5 * 60 * 1000);
        session.destroy();
        return reject(new Error('DoH ALPN fallback'));
      }
      const entry = { session, idleTimer: null, active: 0 };
      dohH2Sessions.set(origin, entry);
      armDohH2Idle(origin, entry);
      resolve(entry);
    });
    session.once('goaway', drop);
    session.once('close', drop);
    session.on('error', (err) => {
      clearTimeout(timer);
      drop();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  }).finally(() => {
    if (dohH2Inflight.get(origin) === pending) dohH2Inflight.delete(origin);
  });
  dohH2Inflight.set(origin, pending);
  return pending;
}

function queryDohHttp2(u, payload, opts) {
  return getDohH2Session(u, opts).then(
    (entry) =>
      new Promise((resolve, reject) => {
        entry.active++;
        clearTimeout(entry.idleTimer);
        let settled = false;
        const finish = (err, val) => {
          if (settled) return;
          settled = true;
          entry.active = Math.max(0, entry.active - 1);
          armDohH2Idle(u.origin, entry);
          if (err) reject(err);
          else resolve(val);
        };
        const stream = entry.session.request({
          ':method': 'POST',
          ':path': `${u.pathname || '/dns-query'}${u.search || ''}`,
          ':scheme': 'https',
          ':authority': u.host,
          'content-type': 'application/dns-message',
          accept: 'application/dns-message',
          'content-length': payload.length,
        });
        stream.setTimeout(opts.timeout || DOH_TIMEOUT_MS, () => stream.destroy(new Error('DoH request timed out')));
        if (opts.signal) {
          if (opts.signal.aborted) {
            stream.destroy(new Error('aborted'));
            return finish(new Error('aborted'));
          }
          const onAbort = () => stream.destroy(new Error('aborted'));
          opts.signal.addEventListener('abort', onAbort, { once: true });
          stream.once('close', () => opts.signal.removeEventListener('abort', onAbort));
        }
        stream.once('response', (headers) => {
          const status = Number(headers[':status'] || 0);
          if (status !== 200) {
            stream.resume();
            return finish(new Error(`DoH server returned HTTP ${status}`));
          }
          const chunks = [];
          let total = 0;
          stream.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_DOH_RESPONSE_BYTES) {
              stream.destroy();
              return finish(new Error('DoH response too large'));
            }
            chunks.push(chunk);
          });
          stream.on('end', () => {
            try {
              finish(null, decodeDnsResponse(Buffer.concat(chunks, total)));
            } catch (err) {
              finish(err);
            }
          });
        });
        stream.on('error', (err) => finish(err));
        stream.end(payload);
      })
  );
}

function queryDohHttp1(u, payload, opts) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error(`Unsupported DoH protocol: ${u.protocol}`));

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const reqOpts = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/dns-message',
        Accept: 'application/dns-message',
        'Content-Length': payload.length,
      },
      agent: opts.agent || dohAgents[u.protocol],
      timeout: opts.timeout || DOH_TIMEOUT_MS,
    };
    if (opts.ca) reqOpts.ca = opts.ca;

    const req = lib.request(u, reqOpts, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`DoH server returned HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_DOH_RESPONSE_BYTES) {
          res.destroy();
          return finish(new Error('DoH response too large'));
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          finish(null, decodeDnsResponse(Buffer.concat(chunks, total)));
        } catch (err) {
          finish(err);
        }
      });
      res.on('error', (err) => finish(err));
    });

    req.on('socket', (sock) => sock.setNoDelay?.(true));
    req.on('timeout', () => req.destroy(new Error('DoH request timed out')));
    req.on('error', (err) => finish(err));
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(new Error('aborted'));
      } else {
        const onAbort = () => req.destroy(new Error('aborted'));
        opts.signal.addEventListener('abort', onAbort, { once: true });
        req.once('close', () => opts.signal.removeEventListener('abort', onAbort));
      }
    }
    req.end(payload);
  });
}

function queryDoh(endpoint, hostname, qtype, opts = {}) {
  let u;
  let payload;
  try {
    u = new URL(endpoint);
    payload = encodeDnsQuery(hostname, qtype);
  } catch (err) {
    return Promise.reject(err);
  }
  const canH2 = u.protocol === 'https:' && !opts.agent && (dohH2Skip.get(u.origin) || 0) <= Date.now();
  if (canH2) {
    return queryDohHttp2(u, payload, opts).catch(() => {
      dohH2Skip.set(u.origin, Date.now() + 5 * 60 * 1000);
      return queryDohHttp1(u, payload, opts);
    });
  }
  return queryDohHttp1(u, payload, opts);
}

/** Interleave IPv4 and IPv6 records per RFC 8305, deprioritizing any penalized address family. */
function interleaveRecords(aRecords, aaaaRecords, penalizedFamily = 0) {
  const first = penalizedFamily === 4 ? aaaaRecords : penalizedFamily === 6 ? aRecords : aRecords;
  const second = first === aRecords ? aaaaRecords : aRecords;
  if (penalizedFamily) return [...first, ...second];
  const out = [];
  const len = Math.max(first.length, second.length);
  for (let i = 0; i < len; i++) {
    if (i < first.length) out.push(first[i]);
    if (i < second.length) out.push(second[i]);
  }
  return out;
}

class DohResolver {
  constructor(config = {}) {
    this.config = { mode: 'system', customUrl: '', ...config };
    this._cache = new Map(); // key -> { rcode, records, expiresAt, staleUntil }
    this._inflight = new Map(); // key -> Promise
    this._rr = new Map(); // hostname -> round-robin index
    this._sysCache = new Map(); // key -> { records, expiresAt, staleUntil }
    this._sysInflight = new Map(); // key -> Promise
    this._familyPenalty = new Map(); // family (4|6) -> expiresAt
  }

  configure(config = {}) {
    this.config = {
      mode: config.mode || 'system',
      customUrl: config.customUrl || '',
      allowHttp: !!config.allowHttp,
      timeout: config.timeout || DOH_TIMEOUT_MS,
      ca: config.ca,
      agent: config.agent,
    };
    this.clearCache();
  }

  clearCache() {
    this._cache.clear();
    this._inflight.clear();
    this._rr.clear();
    this._sysCache.clear();
    this._sysInflight.clear();
    this._familyPenalty.clear();
  }

  reportFamilyFailure(family) {
    if (family === 4 || family === 6) {
      this._familyPenalty.set(family, Date.now() + FAMILY_PENALTY_MS);
    }
  }

  reportFamilySuccess(family) {
    if (family === 4 || family === 6) this._familyPenalty.delete(family);
  }

  _penalizedFamily(now = Date.now()) {
    for (const f of [6, 4]) {
      const until = this._familyPenalty.get(f);
      if (until && until > now) return f;
      if (until) this._familyPenalty.delete(f);
    }
    return 0;
  }

  getEndpoint() {
    return resolveDohEndpoint(this.config, { allowHttp: !!this.config.allowHttp });
  }

  isPreset() {
    const mode = String(this.config.mode || 'system').trim().toLowerCase();
    return Object.hasOwn(DOH_PROVIDERS, mode);
  }

  _getCached(key, now = Date.now()) {
    const hit = this._cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt > now) {
      // Touch for LRU ordering.
      this._cache.delete(key);
      this._cache.set(key, hit);
      return { ...hit, stale: false };
    }
    if (hit.staleUntil && hit.staleUntil > now && hit.records.length) {
      return { ...hit, stale: true };
    }
    this._cache.delete(key);
    return null;
  }

  _putCache(key, rcode, records) {
    const minTtlSec = records.length ? records.reduce((m, r) => Math.min(m, r.ttl ?? 60), Infinity) : 30;
    const ttlMs =
      rcode === 3
        ? NEGATIVE_TTL_MS
        : Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, (Number.isFinite(minTtlSec) ? minTtlSec : 60) * 1000));
    if (this._cache.has(key)) this._cache.delete(key);
    while (this._cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this._cache.keys().next().value;
      if (oldest !== undefined) this._cache.delete(oldest);
      else break;
    }
    const expiresAt = Date.now() + ttlMs;
    this._cache.set(key, {
      rcode,
      records,
      expiresAt,
      staleUntil: rcode === 0 && records.length ? expiresAt + STALE_GRACE_MS : expiresAt,
    });
  }

  _fetchType(endpoint, host, qtype, key) {
    let p = this._inflight.get(key);
    if (!p) {
      p = queryDoh(endpoint, host, qtype, {
        timeout: this.config.timeout || DOH_TIMEOUT_MS,
        ca: this.config.ca,
        agent: this.config.agent,
      })
        .then((res) => {
          if (res.rcode === 0 || res.rcode === 3) this._putCache(key, res.rcode, res.records);
          return res;
        })
        .finally(() => {
          if (this._inflight.get(key) === p) this._inflight.delete(key);
        });
      this._inflight.set(key, p);
    }
    return p;
  }

  async _queryType(endpoint, host, qtype) {
    const key = `${endpoint}|${host}|${qtype}`;
    const cached = this._getCached(key);
    if (cached) {
      if (cached.stale) {
        // Stale-while-revalidate: serve immediately and refresh in background.
        this._fetchType(endpoint, host, qtype, key).catch(() => {}); // background DNS refresh failure keeps previous entry until expiry
      }
      return { rcode: cached.rcode, records: cached.records };
    }
    return this._fetchType(endpoint, host, qtype, key);
  }

  _resolveSystemCached(hostname, family = 0) {
    const hostKey = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
    const key = `${hostKey}|${family}`;
    const now = Date.now();
    const hit = this._sysCache.get(key);
    if (hit && hit.expiresAt > now) {
      this._sysCache.delete(key);
      this._sysCache.set(key, hit);
      return Promise.resolve(hit.records);
    }
    const fetchSys = () => {
      let p = this._sysInflight.get(key);
      if (!p) {
        p = new Promise((resolve, reject) => {
          const opts = family ? { family, all: true } : { all: true };
          dns.lookup(hostname, opts, (err, list) => {
            if (err) return reject(err);
            const recs = (Array.isArray(list) ? list : []).map(({ address, family: f }) => ({ address, family: f }));
            if (!recs.length) {
              const e = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
              e.code = 'ENOTFOUND';
              e.hostname = hostname;
              return reject(e);
            }
            if (this._sysCache.has(key)) this._sysCache.delete(key);
            while (this._sysCache.size >= MAX_CACHE_ENTRIES) {
              const oldest = this._sysCache.keys().next().value;
              if (oldest !== undefined) this._sysCache.delete(oldest);
              else break;
            }
            const expiresAt = Date.now() + MIN_TTL_MS;
            this._sysCache.set(key, { records: recs, expiresAt, staleUntil: expiresAt + STALE_GRACE_MS });
            resolve(recs);
          });
        }).finally(() => {
          if (this._sysInflight.get(key) === p) this._sysInflight.delete(key);
        });
        this._sysInflight.set(key, p);
      }
      return p;
    };
    if (hit && hit.staleUntil > now && hit.records.length) {
      fetchSys().catch(() => {}); // background system DNS refresh failure falls back on next expiry
      return Promise.resolve(hit.records);
    }
    return fetchSys();
  }

  async resolve(hostname, family = 0) {
    const endpoint = this.getEndpoint();
    if (!endpoint) throw new Error('DoH is disabled');
    const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');

    if (family === 4) {
      const r = await this._queryType(endpoint, host, QTYPE_A);
      if (r.records.length) return r.records;
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      err.code = 'ENOTFOUND';
      err.hostname = hostname;
      err.rcode = r.rcode;
      throw err;
    }
    if (family === 6) {
      const r = await this._queryType(endpoint, host, QTYPE_AAAA);
      if (r.records.length) return r.records;
      const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
      err.code = 'ENOTFOUND';
      err.hostname = hostname;
      err.rcode = r.rcode;
      throw err;
    }

    const pA = this._queryType(endpoint, host, QTYPE_A).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason })
    );
    const pAAAA = this._queryType(endpoint, host, QTYPE_AAAA).then(
      (value) => ({ status: 'fulfilled', value }),
      (reason) => ({ status: 'rejected', reason })
    );

    // Happy Eyeballs fast-path: once either A or AAAA returns usable records, wait
    // at most a brief grace window for the sibling query so a slow/dropped AAAA
    // response never stalls connection startup.
    const graceMs = this.config.graceMs ?? HAPPY_EYEBALLS_GRACE_MS;
    const waitGrace = (other) =>
      new Promise((resolve) => {
        let done = false;
        const finish = (val) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(val);
        };
        const t = setTimeout(() => finish(null), graceMs);
        t.unref?.();
        other.then(finish);
      });

    let aRes = null;
    let aaaaRes = null;
    const first = await Promise.race([
      pA.then((r) => ({ kind: 'a', r })),
      pAAAA.then((r) => ({ kind: 'aaaa', r })),
    ]);
    if (first.kind === 'a') {
      aRes = first.r;
      if (aRes.status === 'fulfilled' && aRes.value.records.length) {
        aaaaRes = await waitGrace(pAAAA);
      } else {
        aaaaRes = await pAAAA;
      }
    } else {
      aaaaRes = first.r;
      if (aaaaRes.status === 'fulfilled' && aaaaRes.value.records.length) {
        aRes = await waitGrace(pA);
      } else {
        aRes = await pA;
      }
    }

    const aRecords = aRes?.status === 'fulfilled' ? aRes.value.records : [];
    const aaaaRecords = aaaaRes?.status === 'fulfilled' ? aaaaRes.value.records : [];
    const records = interleaveRecords(aRecords, aaaaRecords, this._penalizedFamily());
    if (records.length) return records;

    if (aRes?.status === 'rejected' && aaaaRes?.status === 'rejected') {
      throw aRes.reason;
    }
    const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    err.code = 'ENOTFOUND';
    err.hostname = hostname;
    err.rcode = aRes?.status === 'fulfilled' ? aRes.value.rcode : aaaaRes?.value?.rcode;
    throw err;
  }

  _deliverRecords(hostname, records, opts, cb) {
    const hostKey = String(hostname || '').toLowerCase();
    const idx = records.length > 1 ? (this._rr.get(hostKey) || 0) % records.length : 0;
    if (records.length > 1) {
      if (this._rr.size >= MAX_CACHE_ENTRIES && !this._rr.has(hostKey)) {
        const oldest = this._rr.keys().next().value;
        if (oldest !== undefined) this._rr.delete(oldest);
      }
      this._rr.set(hostKey, (idx + 1) % records.length);
    }
    if (opts.all) {
      const rotated = idx ? [...records.slice(idx), ...records.slice(0, idx)] : records;
      cb(null, rotated.map(({ address, family: f }) => ({ address, family: f })));
    } else {
      cb(null, records[idx].address, records[idx].family);
    }
  }

  /** Node-compatible `lookup(hostname, [options], callback)` function. */
  createLookup() {
    return (hostname, options, callback) => {
      let opts = options;
      let cb = callback;
      if (typeof options === 'function') {
        cb = options;
        opts = {};
      } else if (typeof options === 'number') {
        opts = { family: options };
      } else if (!opts) {
        opts = {};
      }

      const ipFamily = net.isIP(hostname);
      if (ipFamily !== 0) {
        return process.nextTick(() => {
          if (opts.all) cb(null, [{ address: hostname, family: ipFamily }]);
          else cb(null, hostname, ipFamily);
        });
      }

      let endpoint = null;
      try {
        endpoint = this.getEndpoint();
      } catch (err) {
        return process.nextTick(() => cb(err));
      }

      if (isLocalHostname(hostname)) {
        return dns.lookup(hostname, opts, cb);
      }

      const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
      if (!endpoint) {
        this._resolveSystemCached(hostname, family).then(
          (records) => this._deliverRecords(hostname, records, opts, cb),
          (err) => cb(err)
        );
        return;
      }

      this.resolve(hostname, family).then(
        (records) => this._deliverRecords(hostname, records, opts, cb),
        (err) => {
          // For built-in preset providers, fall back to system DNS so private
          // split-horizon corporate domains or offline LAN hosts keep working.
          if (this.isPreset()) return dns.lookup(hostname, opts, cb);
          cb(err);
        }
      );
    };
  }
}

module.exports = {
  DOH_PROVIDERS,
  QTYPE_A,
  QTYPE_AAAA,
  DohResolver,
  encodeDnsQuery,
  decodeDnsResponse,
  queryDoh,
  normalizeDohUrl,
  resolveDohEndpoint,
  isLocalHostname,
  destroyDohAgents,
};
