'use strict';

// RFC 5854 (.meta4) and Metalink v3 (.metalink) XML parser.
// Extracts files with mirror URLs (sorted by priority), size, and cryptographic checksums.

const ALGO_MAP = {
  'sha-256': 'sha256',
  sha256: 'sha256',
  'sha-512': 'sha512',
  sha512: 'sha512',
  'sha-1': 'sha1',
  sha1: 'sha1',
  md5: 'md5',
};

function decodeXml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

/** Parse a .meta4 or .metalink XML string into an array of { filename, size, url, mirrors, expectedHash, description }. */
function parseMetalink(xml) {
  const text = String(xml || '');
  if (!/<metalink\b/i.test(text) || !/<file\b/i.test(text)) return [];
  const files = [];
  const fileRe = /<file\b([^>]*)>([\s\S]*?)<\/file>/gi;
  let fm;
  while ((fm = fileRe.exec(text))) {
    const attrs = fm[1];
    const body = fm[2];
    const nameMatch = /\bname="([^"]+)"/i.exec(attrs);
    const filename = nameMatch ? decodeXml(nameMatch[1]) : '';
    const sizeMatch = /<size>\s*(\d+)\s*<\/size>/i.exec(body);
    const size = sizeMatch ? Number(sizeMatch[1]) : -1;
    const descMatch = /<description>([\s\S]*?)<\/description>/i.exec(body);
    const description = descMatch ? decodeXml(descMatch[1]).slice(0, 300) : '';

    // Pick strongest available whole-file hash (sha512 > sha256 > sha1 > md5).
    const hashes = new Map();
    const hashRe = /<hash\b[^>]*\btype="([^"]+)"[^>]*>([0-9a-f\s]+)<\/hash>/gi;
    let hm;
    while ((hm = hashRe.exec(body))) {
      const algo = ALGO_MAP[hm[1].toLowerCase()];
      const hex = hm[2].replace(/\s+/g, '').toLowerCase();
      if (algo && /^[0-9a-f]+$/.test(hex)) hashes.set(algo, hex);
    }
    let expectedHash = null;
    for (const algo of ['sha256', 'sha512', 'sha1', 'md5']) {
      if (hashes.has(algo)) {
        expectedHash = { algorithm: algo, hex: hashes.get(algo) };
        break;
      }
    }

    // Collect http(s) mirror URLs with optional priority (RFC 5854: lower number = higher priority; v3: preference 1-100 higher wins).
    const mirrors = [];
    const seen = new Set();
    const urlRe = /<url\b([^>]*)>([\s\S]*?)<\/url>/gi;
    let um;
    while ((um = urlRe.exec(body))) {
      const uAttrs = um[1];
      const rawUrl = decodeXml(um[2]);
      if (!/^https?:\/\//i.test(rawUrl) || seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      const prio = /\bpriority="(\d+)"/i.exec(uAttrs);
      const pref = /\bpreference="(\d+)"/i.exec(uAttrs);
      const loc = /\blocation="([^"]+)"/i.exec(uAttrs);
      // Normalize so smaller sortScore = preferred mirror.
      const score = prio ? Number(prio[1]) : pref ? 1000 - Number(pref[1]) : 500;
      mirrors.push({ url: rawUrl, score, location: loc ? loc[1] : '' });
    }
    mirrors.sort((a, b) => a.score - b.score);
    if (!mirrors.length) continue;

    files.push({
      filename,
      size: Number.isFinite(size) && size > 0 ? size : -1,
      url: mirrors[0].url,
      mirrors: mirrors.slice(1).map((m) => m.url),
      expectedHash,
      description,
    });
  }
  return files;
}

module.exports = { parseMetalink };
