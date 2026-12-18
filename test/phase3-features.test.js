'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { Download } = require('../src/core/download');
const { Manager } = require('../src/core/manager');
const { MediaJob } = require('../src/core/media');
const { expandBatch, matchRoutingRules } = require('../src/core/rules');
const { resolveProxyForUrl, shouldBypassProxy, createProxyAgent } = require('../src/core/proxy');
const { parseMetalink } = require('../src/core/metalink');
const { parseCurlCommands, parseHar, parseIdmEf2, parseChecksumSidecar } = require('../src/core/importers');
const { request } = require('../src/core/http');
const { listen } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rdm-p3-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('Proxy resolution supports system env, NO_PROXY bypass, and live HTTP CONNECT + SOCKS5 tunnels', async (t) => {
  assert.equal(shouldBypassProxy('localhost', ''), true);
  assert.equal(shouldBypassProxy('api.corp.local', '*.corp.local, example.org'), true);
  assert.equal(shouldBypassProxy('downloads.example.net', '*.corp.local'), false);

  const sys = resolveProxyForUrl(
    'https://files.example.com/a.zip',
    { mode: 'system' },
    { HTTPS_PROXY: 'http://user:pass@proxy.local:8080', NO_PROXY: 'intranet.local' }
  );
  assert.equal(sys.scheme, 'http');
  assert.equal(sys.host, 'proxy.local');
  assert.equal(sys.port, 8080);
  assert.equal(sys.user, 'user');
  assert.equal(sys.pass, 'pass');

  // Target HTTP server.
  const target = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '5' });
    res.end('hello');
  });
  await listen(target);
  t.after(() => (target.closeAllConnections(), target.close()));
  const targetPort = target.address().port;

  // 1. Live HTTP CONNECT proxy server with Basic Proxy-Authorization check.
  let connectHits = 0;
  const connectProxy = http.createServer();
  connectProxy.on('connect', (req, clientSock, head) => {
    connectHits++;
    const auth = req.headers['proxy-authorization'];
    const expected = 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64');
    if (auth !== expected) {
      clientSock.end('HTTP/1.1 407 Proxy Auth Required\r\n\r\n');
      return;
    }
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSock);
      clientSock.pipe(upstream);
    });
    upstream.on('error', () => clientSock.destroy());
  });
  await listen(connectProxy);
  t.after(() => (connectProxy.closeAllConnections(), connectProxy.close()));

  const connectAgent = createProxyAgent(
    { scheme: 'http', host: '127.0.0.1', port: connectProxy.address().port, user: 'alice', pass: 's3cr3t' },
    'http:'
  );
  const { res: r1 } = await request(`http://127.0.0.1:${targetPort}/ok`, { agent: connectAgent, timeout: 5000 });
  const chunks1 = [];
  for await (const c of r1) chunks1.push(c);
  assert.equal(Buffer.concat(chunks1).toString(), 'hello');
  assert.equal(connectHits, 1, 'request tunneled via HTTP CONNECT proxy');

  // 2. Live SOCKS5 proxy server (no-auth, ATYP=0x03 domain/IP).
  let socksHits = 0;
  const openSocks = new Set();
  const socksServer = net.createServer((sock) => {
    socksHits++;
    openSocks.add(sock);
    sock.once('close', () => openSocks.delete(sock));
    let stage = 0;
    sock.on('data', (buf) => {
      if (stage === 0) {
        stage = 1;
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 1) {
        stage = 2;
        const len = buf[4];
        const host = buf.subarray(5, 5 + len).toString('utf8');
        const port = buf.readUInt16BE(5 + len);
        const up = net.connect(port, host, () => {
          openSocks.add(up);
          up.once('close', () => openSocks.delete(up));
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          const extra = buf.subarray(5 + len + 2);
          if (extra.length) up.write(extra);
          up.pipe(sock);
          sock.pipe(up);
        });
        up.on('error', () => sock.destroy());
      }
    });
  });
  await listen(socksServer);
  t.after(() => {
    for (const s of openSocks) s.destroy();
    socksServer.close();
  });

  const socksAgent = createProxyAgent(
    { scheme: 'socks5', host: '127.0.0.1', port: socksServer.address().port, user: '', pass: '' },
    'http:'
  );
  const { res: r2 } = await request(`http://127.0.0.1:${targetPort}/ok`, { agent: socksAgent, timeout: 5000 });
  const chunks2 = [];
  for await (const c of r2) chunks2.push(c);
  assert.equal(Buffer.concat(chunks2).toString(), 'hello');
  assert.equal(socksHits, 1, 'request tunneled via SOCKS5 proxy');
});

test('Metalink XML parser and automatic multi-mirror failover download', async (t) => {
  const payload = crypto.randomBytes(128 * 1024);
  const payloadHash = sha(payload);

  const deadSrv = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const goodSrv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] !== '' ? Math.min(payload.length - 1, +m[2]) : payload.length - 1;
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${payload.length}`, 'Content-Length': end - start + 1 });
    res.end(payload.subarray(start, end + 1));
  });
  await Promise.all([listen(deadSrv), listen(goodSrv)]);
  t.after(() => {
    deadSrv.closeAllConnections();
    deadSrv.close();
    goodSrv.closeAllConnections();
    goodSrv.close();
  });

  const deadUrl = `http://127.0.0.1:${deadSrv.address().port}/release.bin`;
  const goodUrl = `http://127.0.0.1:${goodSrv.address().port}/release.bin`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <metalink xmlns="urn:ietf:params:xml:ns:metalink">
      <file name="release.bin">
        <size>${payload.length}</size>
        <hash type="sha-256">${payloadHash}</hash>
        <url priority="1">${deadUrl}</url>
        <url priority="2">${goodUrl}</url>
      </file>
    </metalink>`;
  const parsed = parseMetalink(xml);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, deadUrl);
  assert.deepEqual(parsed[0].mirrors, [goodUrl]);
  assert.deepEqual(parsed[0].expectedHash, { algorithm: 'sha256', hex: payloadHash });

  const dir = tmp();
  const d = new Download(
    { id: 'ml', url: parsed[0].url, mirrors: parsed[0].mirrors, filename: 'release.bin', filenameLocked: true, dir, connections: 2, segments: [], status: 'paused' },
    { timeout: 5000 }
  );
  await d.start();
  assert.equal(d.r.status, 'completed', d.r.error);
  assert.equal(d.r.activeMirror, goodUrl);
  assert.equal(sha(fs.readFileSync(path.join(dir, 'release.bin'))), payloadHash);
});

test('expandBatch supports multi-range brackets, steps, and brace lists alongside single *', () => {
  assert.deepEqual(expandBatch({ pattern: 'https://x.com/img_[01-05:2].jpg' }), [
    'https://x.com/img_01.jpg',
    'https://x.com/img_03.jpg',
    'https://x.com/img_05.jpg',
  ]);
  assert.deepEqual(expandBatch({ pattern: 'https://x.com/{en,de}/part_[a-b].zip' }), [
    'https://x.com/en/part_a.zip',
    'https://x.com/en/part_b.zip',
    'https://x.com/de/part_a.zip',
    'https://x.com/de/part_b.zip',
  ]);
  assert.deepEqual(expandBatch({ pattern: 'https://x.com/f*.bin', kind: 'numbers', from: 1, to: 5, step: 2, width: 2 }), [
    'https://x.com/f01.bin',
    'https://x.com/f03.bin',
    'https://x.com/f05.bin',
  ]);
});

test('cURL, HAR, IDM .ef2, and checksum sidecar importers preserve metadata and attach hashes', (t) => {
  const curl = parseCurlCommands(
    `curl 'https://cdn.example.com/pkg.tar.gz' -H 'Cookie: sid=abc' -H 'Referer: https://example.com/dl' -H 'Authorization: Bearer tok123' -A 'CustomUA' -o 'custom.tar.gz'`
  );
  assert.equal(curl.length, 1);
  assert.equal(curl[0].url, 'https://cdn.example.com/pkg.tar.gz');
  assert.equal(curl[0].cookies, 'sid=abc');
  assert.equal(curl[0].referer, 'https://example.com/dl');
  assert.equal(curl[0].authorization, 'Bearer tok123');
  assert.equal(curl[0].filename, 'custom.tar.gz');

  const har = parseHar({
    log: {
      entries: [
        {
          request: {
            method: 'GET',
            url: 'https://files.example.com/movie.mp4',
            headers: [{ name: 'Referer', value: 'https://files.example.com/' }],
            cookies: [{ name: 'a', value: '1' }],
          },
          response: { content: { size: 4096 } },
        },
      ],
    },
  });
  assert.equal(har.length, 1);
  assert.equal(har[0].cookies, 'a=1');
  assert.equal(har[0].size, 4096);

  const ef2 = parseIdmEf2('<\r\nhttps://example.com/a.zip\r\nreferer: https://example.com/\r\ncookie: k=v\r\n>');
  assert.equal(ef2.length, 1);
  assert.equal(ef2[0].cookies, 'k=v');

  const hashHex = 'a'.repeat(64);
  const sums = parseChecksumSidecar(`${hashHex}  *pkg.tar.gz\nSHA256 (other.zip) = ${'b'.repeat(64)}\n`);
  assert.deepEqual(sums.get('pkg.tar.gz'), { algorithm: 'sha256', hex: hashHex });
  assert.deepEqual(sums.get('other.zip'), { algorithm: 'sha256', hex: 'b'.repeat(64) });

  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));
  const added = m.importText(`curl 'https://cdn.example.com/pkg.tar.gz' -o 'pkg.tar.gz'`);
  assert.equal(added.length, 1);
  const applied = m.applyChecksumSidecar(`${hashHex}  pkg.tar.gz`);
  assert.equal(applied.matched, 1);
  assert.deepEqual(m.get(added[0].id).r.expectedHash, { algorithm: 'sha256', hex: hashHex });
});

test('Smart routing rules, tags, duplicate policy, bandwidth profiles, backup/restore, CSV/JSON export & webhooks', async (t) => {
  const m = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m._saveTimer));

  let webhookBody = null;
  const hookSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      webhookBody = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(200);
      res.end('ok');
    });
  });
  await listen(hookSrv);
  t.after(() => (hookSrv.closeAllConnections(), hookSrv.close()));

  const fileSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '4' });
    res.end('test');
  });
  await listen(fileSrv);
  t.after(() => (fileSrv.closeAllConnections(), fileSrv.close()));

  m.updateSettings({
    duplicatePolicy: 'skip',
    webhookUrl: `http://127.0.0.1:${hookSrv.address().port}/hook`,
    routingRules: [
      { name: 'ISOs', enabled: true, ext: 'iso', tags: ['linux', 'os'], speedLimitKB: 2048, category: 'programs' },
    ],
  });

  const hit = matchRoutingRules(m.settings.routingRules, { url: 'https://mirror.example/ubuntu.iso', filename: 'ubuntu.iso' });
  assert.equal(hit.name, 'ISOs');

  const v1 = m.add({ url: 'https://mirror.example/ubuntu.iso', filename: 'ubuntu.iso' });
  assert.deepEqual(v1.tags, ['linux', 'os']);
  assert.equal(v1.category, 'programs');
  assert.equal(v1.speedLimit, 2048 * 1024);

  // duplicatePolicy: 'skip' returns existing item without adding a second record.
  const vDup = m.add({ url: 'https://mirror.example/ubuntu.iso', filename: 'ubuntu.iso' });
  assert.equal(vDup.id, v1.id);
  assert.equal(m.items.size, 1);

  // Bandwidth profiles + backup/restore + CSV/JSON export.
  m.applyBandwidthProfile('gaming');
  assert.equal(m.settings.speedLimiterOn, true);
  assert.equal(m.settings.speedLimitKB, 512);
  const backup = m.exportBackup();
  assert.equal(backup.version, 1);
  assert.match(m.exportHistoryCsv(), /Filename,URL,Status/);
  assert.equal(JSON.parse(m.exportHistoryJson()).length, 1);

  const m2 = new Manager({ dataDir: tmp(), downloadDir: tmp() });
  t.after(() => clearTimeout(m2._saveTimer));
  m2.importBackup(backup);
  assert.equal(m2.settings.speedLimitKB, 512);

  // Webhook delivery on download completion.
  const vHook = m.add({ url: `http://127.0.0.1:${fileSrv.address().port}/small.txt`, filename: 'small.txt', start: 'now', duplicatePolicy: 'rename' });
  await new Promise((resolve) => m.once('completed', resolve));
  for (let i = 0; i < 40 && !webhookBody; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(webhookBody?.event, 'completed');
  assert.equal(webhookBody?.filename, vHook.filename);
});

test('MediaJob builds rich yt-dlp arguments for proxy, subtitles, audio transcode, metadata, SponsorBlock & clips', () => {
  const job = new MediaJob(
    {
      id: 'm1',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      dir: tmp(),
      title: 'Demo',
      audioFormat: 'mp3',
      embedSubs: true,
      subLangs: 'en.*,id',
      embedMetadata: true,
      embedThumbnail: true,
      embedChapters: true,
      sponsorblock: 'sponsor,intro',
      clipRange: '00:10-01:20',
      codec: 'av1',
      liveFromStart: true,
    },
    {
      tools: { ffmpeg: () => '/usr/bin/ffmpeg' },
      proxyUrlFor: () => 'socks5://127.0.0.1:1080',
    }
  );
  const args = job.args(null);
  assert.ok(args.includes('--proxy') && args.includes('socks5://127.0.0.1:1080'));
  assert.ok(args.includes('-x') && args.includes('--audio-format') && args.includes('mp3'));
  assert.ok(args.includes('--write-subs') && args.includes('--embed-subs') && args.includes('en.*,id'));
  assert.ok(args.includes('--embed-metadata') && args.includes('--embed-thumbnail') && args.includes('--embed-chapters'));
  assert.ok(args.includes('--sponsorblock-remove') && args.includes('sponsor,intro'));
  assert.ok(args.includes('--download-sections') && args.includes('*00:10-01:20'));
  assert.ok(args.includes('--live-from-start'));
  assert.ok(args.includes('res,vcodec:av01,ext:mp4:m4a'));
});
