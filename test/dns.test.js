'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DOH_PROVIDERS,
  QTYPE_A,
  QTYPE_AAAA,
  DohResolver,
  encodeDnsQuery,
  decodeDnsResponse,
  normalizeDohUrl,
  resolveDohEndpoint,
  isLocalHostname,
  destroyDohAgents,
} = require('../src/core/dns');
const { probe, configureDns, getDnsConfig, formatNetworkError, resetAgents } = require('../src/core/http');
const { Manager } = require('../src/core/manager');

/** Build an RFC 1035 DNS response packet echoing the question and appending A/AAAA answers. */
function buildDnsReply(queryBuf, answers = [], rcode = 0) {
  // Parse question end
  let off = 12;
  while (off < queryBuf.length && queryBuf[off] !== 0) off += 1 + queryBuf[off];
  off += 1 + 4; // root 0 + qtype + qclass
  const question = queryBuf.subarray(12, off);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(queryBuf.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | (rcode & 0x0f), 2); // QR=1, RD=1, RA=1
  header.writeUInt16BE(1, 4); // QDCOUNT=1
  header.writeUInt16BE(answers.length, 6); // ANCOUNT

  const parts = [header, question];
  for (const a of answers) {
    // Compressed pointer to question QNAME at offset 12 (0xC00C)
    const namePtr = Buffer.from([0xc0, 0x0c]);
    let rdata;
    let type;
    if (a.type === QTYPE_A) {
      type = QTYPE_A;
      rdata = Buffer.from(a.ip.split('.').map(Number));
    } else if (a.type === QTYPE_AAAA) {
      type = QTYPE_AAAA;
      rdata = Buffer.alloc(16);
      const groups = a.ip.split(':');
      for (let i = 0; i < 8; i++) rdata.writeUInt16BE(parseInt(groups[i] || '0', 16), i * 2);
    } else if (a.type === 5) {
      // CNAME dummy record
      type = 5;
      rdata = Buffer.from([1, 97, 0]);
    }
    const meta = Buffer.alloc(10);
    meta.writeUInt16BE(type, 0);
    meta.writeUInt16BE(1, 2); // IN
    meta.writeUInt32BE(a.ttl ?? 120, 4);
    meta.writeUInt16BE(rdata.length, 8);
    parts.push(namePtr, meta, rdata);
  }
  return Buffer.concat(parts);
}

function readQnameAndType(queryBuf) {
  let off = 12;
  const labels = [];
  while (off < queryBuf.length && queryBuf[off] !== 0) {
    const len = queryBuf[off++];
    labels.push(queryBuf.subarray(off, off + len).toString('ascii'));
    off += len;
  }
  const qtype = queryBuf.readUInt16BE(off + 1);
  return { name: labels.join('.').toLowerCase(), qtype };
}

test('DNS wire format encodes queries and decodes compressed A, AAAA, CNAME, and NXDOMAIN responses', () => {
  const qA = encodeDnsQuery('videos.example.org.', QTYPE_A);
  assert.deepStrictEqual(readQnameAndType(qA), { name: 'videos.example.org', qtype: QTYPE_A });

  const reply = buildDnsReply(qA, [
    { type: 5, ttl: 60 }, // CNAME should be skipped cleanly
    { type: QTYPE_A, ip: '203.0.113.42', ttl: 180 },
    { type: QTYPE_AAAA, ip: '2001:0db8:0000:0000:0000:0000:0000:0001', ttl: 90 },
  ]);
  const decoded = decodeDnsResponse(reply);
  assert.strictEqual(decoded.rcode, 0);
  assert.deepStrictEqual(decoded.records, [
    { address: '203.0.113.42', family: 4, ttl: 180 },
    { address: '2001:db8::1', family: 6, ttl: 90 },
  ]);

  const nx = decodeDnsResponse(buildDnsReply(qA, [], 3));
  assert.strictEqual(nx.rcode, 3);
  assert.deepStrictEqual(nx.records, []);

  assert.throws(() => decodeDnsResponse(Buffer.alloc(4)), /Truncated/);
});

test('local hostnames bypass DoH and DoH URL validation enforces HTTPS', () => {
  for (const h of ['127.0.0.1', '::1', 'localhost', 'app.localhost', 'nas.local', 'router.lan', 'intranet']) {
    assert.strictEqual(isLocalHostname(h), true, `expected local: ${h}`);
  }
  for (const h of ['example.com', 'videos.ohentai.org', 'sub.domain.co.id']) {
    assert.strictEqual(isLocalHostname(h), false, `expected public: ${h}`);
  }

  assert.strictEqual(resolveDohEndpoint({ mode: 'system' }), null);
  assert.strictEqual(resolveDohEndpoint({ mode: 'cloudflare' }), DOH_PROVIDERS.cloudflare);
  assert.strictEqual(resolveDohEndpoint({ mode: 'google' }), DOH_PROVIDERS.google);
  assert.strictEqual(resolveDohEndpoint({ mode: 'quad9' }), DOH_PROVIDERS.quad9);
  assert.strictEqual(normalizeDohUrl('https://dns.quad9.net/dns-query'), 'https://dns.quad9.net/dns-query');
  assert.throws(() => normalizeDohUrl('http://insecure.example/dns-query'), /https:\/\//);
  assert.throws(() => normalizeDohUrl('not a url'), /Invalid DNS over HTTPS URL/);
});

test('DoH resolver integrates with http.probe, caches answers, and deduplicates parallel lookups', async (t) => {
  const prevDns = getDnsConfig();
  const queries = [];

  // Mock RFC 8484 DoH server resolving *.doh.test -> 127.0.0.1
  const dohServer = http.createServer((req, res) => {
    assert.strictEqual(req.method, 'POST');
    assert.strictEqual(req.headers['content-type'], 'application/dns-message');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const { name, qtype } = readQnameAndType(body);
      queries.push({ name, qtype });
      const answers =
        name === 'files.doh.test' && qtype === QTYPE_A ? [{ type: QTYPE_A, ip: '127.0.0.1', ttl: 120 }] : [];
      const rcode = name === 'files.doh.test' ? 0 : 3;
      const reply = buildDnsReply(body, answers, rcode);
      res.writeHead(200, { 'Content-Type': 'application/dns-message', 'Content-Length': reply.length });
      res.end(reply);
    });
  });

  const fileBody = Buffer.from('hello via doh');
  const fileServer = http.createServer((req, res) => {
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes 0-${fileBody.length - 1}/${fileBody.length}`,
      'Content-Length': fileBody.length,
    });
    res.end(fileBody);
  });

  await new Promise((r) => dohServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => fileServer.listen(0, '127.0.0.1', r));
  t.after(() => {
    configureDns(prevDns);
    destroyDohAgents();
    resetAgents();
    dohServer.close();
    fileServer.close();
  });

  const dohUrl = `http://127.0.0.1:${dohServer.address().port}/dns-query`;
  const filePort = fileServer.address().port;

  configureDns({ mode: 'custom', customUrl: dohUrl, allowHttp: true });

  // Parallel probes to the same host should deduplicate DoH queries.
  const [p1, p2] = await Promise.all([
    probe(`http://files.doh.test:${filePort}/clip.mp4`),
    probe(`http://files.doh.test:${filePort}/clip.mp4`),
  ]);
  p1.res.destroy();
  p2.res.destroy();
  assert.strictEqual(p1.filename, 'clip.mp4');
  assert.strictEqual(p1.size, fileBody.length);
  assert.strictEqual(p1.resumable, true);
  assert.strictEqual(queries.filter((q) => q.qtype === QTYPE_A).length, 1);

  // Subsequent probe hits the DNS cache without another DoH query.
  const countBefore = queries.length;
  const p3 = await probe(`http://files.doh.test:${filePort}/clip.mp4`);
  p3.res.destroy();
  assert.strictEqual(queries.length, countBefore);

  // Reconfiguring DNS clears the cache and queries again.
  configureDns({ mode: 'custom', customUrl: dohUrl, allowHttp: true });
  const p4 = await probe(`http://files.doh.test:${filePort}/clip.mp4`);
  p4.res.destroy();
  assert.ok(queries.length > countBefore);
});

test('DohResolver lookup supports both { all: true } and single-address callbacks', async (t) => {
  const dohServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const { qtype } = readQnameAndType(body);
      const answers =
        qtype === QTYPE_A
          ? [{ type: QTYPE_A, ip: '198.51.100.10', ttl: 60 }]
          : [{ type: QTYPE_AAAA, ip: '2001:0db8:0000:0000:0000:0000:0000:0010', ttl: 60 }];
      const reply = buildDnsReply(body, answers, 0);
      res.writeHead(200, { 'Content-Type': 'application/dns-message', 'Content-Length': reply.length });
      res.end(reply);
    });
  });
  await new Promise((r) => dohServer.listen(0, '127.0.0.1', r));
  t.after(() => {
    destroyDohAgents();
    dohServer.close();
  });

  const resolver = new DohResolver({
    mode: 'custom',
    customUrl: `http://127.0.0.1:${dohServer.address().port}/dns-query`,
    allowHttp: true,
  });
  const lookup = resolver.createLookup();

  const all = await new Promise((resolve, reject) =>
    lookup('dual.example.test', { all: true }, (err, addrs) => (err ? reject(err) : resolve(addrs)))
  );
  assert.deepStrictEqual(all, [
    { address: '198.51.100.10', family: 4 },
    { address: '2001:db8::10', family: 6 },
  ]);

  const single = await new Promise((resolve, reject) =>
    lookup('dual.example.test', { family: 4 }, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam })))
  );
  assert.deepStrictEqual(single, { addr: '198.51.100.10', fam: 4 });
});

test('formatNetworkError produces clear, fatal messages for TLS mismatch and actionable DNS errors', () => {
  const rawTls = new Error(
    "Hostname/IP does not match certificate's altnames: Host: videos.ohentai.org. is not in the cert's altnames: DNS:internetbaik.telkomsel.com, DNS:internettepat.telkomsel.com"
  );
  rawTls.code = 'ERR_TLS_CERT_ALTNAME_INVALID';

  const formatted = formatNetworkError(rawTls, 'https://videos.ohentai.org/video.mp4');
  assert.strictEqual(formatted.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
  assert.strictEqual(formatted.fatal, true);
  assert.match(formatted.message, /TLS certificate mismatch/);
  assert.match(formatted.message, /internetbaik\.telkomsel\.com/);
  assert.match(formatted.message, /videos\.ohentai\.org/);
  assert.match(formatted.message, /Options → Connection/);

  const rawExpired = new Error('certificate has expired');
  rawExpired.code = 'CERT_HAS_EXPIRED';
  const expired = formatNetworkError(rawExpired, 'https://expired.example.test/file.bin');
  assert.strictEqual(expired.fatal, true);
  assert.match(expired.message, /TLS certificate check failed/);

  const rawDns = new Error('getaddrinfo ENOTFOUND missing.example.test');
  rawDns.code = 'ENOTFOUND';
  rawDns.hostname = 'missing.example.test';
  const dnsErr = formatNetworkError(rawDns, 'https://missing.example.test/file.bin');
  assert.strictEqual(dnsErr.fatal, false);
  assert.match(dnsErr.message, /Could not resolve "missing\.example\.test"/);
  assert.match(dnsErr.message, /Options → Connection/);

  const aborted = new Error('aborted');
  assert.strictEqual(formatNetworkError(aborted), aborted);
});

test('Manager persists and validates DNS over HTTPS settings', async (t) => {
  const prevDns = getDnsConfig();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-dns-'));
  const mgr = new Manager({ dataDir: path.join(root, 'data'), downloadDir: path.join(root, 'dl') });
  mgr.load();
  t.after(async () => {
    await mgr.shutdown();
    configureDns(prevDns);
    resetAgents();
  });

  assert.strictEqual(mgr.settings.dnsMode, 'cloudflare');
  assert.strictEqual(getDnsConfig().mode, 'cloudflare');

  assert.throws(
    () => mgr.updateSettings({ dnsMode: 'custom', dnsCustomUrl: 'http://not-https.example/dns-query' }),
    /https:\/\//
  );
  // Failed validation must not have altered saved settings.
  assert.strictEqual(mgr.settings.dnsMode, 'cloudflare');

  mgr.updateSettings({ dnsMode: 'google' });
  assert.strictEqual(getDnsConfig().mode, 'google');

  mgr.updateSettings({ dnsMode: 'custom', dnsCustomUrl: 'https://dns.quad9.net/dns-query' });
  assert.strictEqual(getDnsConfig().mode, 'custom');
  assert.strictEqual(getDnsConfig().customUrl, 'https://dns.quad9.net/dns-query');
});
