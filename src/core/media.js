'use strict';

// Video and stream downloads (YouTube and other sites, HLS, DASH) through yt-dlp.
// Direct files keep using the segmented engine in download.js; this module only
// handles what needs a site extractor or fragment downloader.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { EventEmitter } = require('node:events');
const { request } = require('./http');

const WIN = process.platform === 'win32';
// yt-dlp_linux is x86-64 only; ARM64 Linux has its own build.
const YTDLP_ASSET = WIN
  ? 'yt-dlp.exe'
  : process.platform === 'darwin'
    ? 'yt-dlp_macos'
    : process.arch === 'arm64'
      ? 'yt-dlp_linux_aarch64'
      : 'yt-dlp_linux';
const YTDLP_URL = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YTDLP_ASSET}`;
const YTDLP_SUMS_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS';
const FFMPEG_ASSET = 'ffmpeg-master-latest-win64-gpl.zip';
const FFMPEG_URL = `https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/${FFMPEG_ASSET}`;
const FFMPEG_SUMS_URL = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/checksums.sha256';
// yt-dlp -J for one video is well under a megabyte; anything near this is runaway output.
const JSON_MAX_BUFFER = 16 * 1024 * 1024;

/** Find `asset` in a sha256sum-style listing ("<hex>  <name>" per line). */
function checksumFor(listing, asset) {
  for (const line of String(listing).split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2].trim() === asset) return m[1].toLowerCase();
  }
  return null;
}
const MARK = 'RDM|';

// ---------- tools ----------

const pathCache = new Map(); // name -> { at, value }

function findOnPath(name) {
  const hit = pathCache.get(name);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  const value = lookupPath(name);
  pathCache.set(name, { at: Date.now(), value });
  return value;
}

function lookupPath(name) {
  const r = spawnSync(WIN ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
}

function findFile(dir, name, depth = 4) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = findFile(path.join(dir, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return null;
}

function lookupPathAsync(name) {
  return new Promise((resolve) => {
    execFile(WIN ? 'where' : 'which', [name], { encoding: 'utf8', timeout: 5000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      resolve(String(out || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null);
    });
  });
}

async function findOnPathAsync(name) {
  const hit = pathCache.get(name);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  const value = await lookupPathAsync(name);
  pathCache.set(name, { at: Date.now(), value });
  return value;
}

async function findFileAsync(dir, name, depth = 4) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = await findFileAsync(path.join(dir, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return null;
}

const TOOL_CACHE_MS = 60000;

class MediaTools extends EventEmitter {
  constructor(toolsDir) {
    super();
    this.dir = toolsDir;
    this.installing = new Set();
    this._cache = new Map(); // 'ytdlp' | 'ffmpeg' -> { at, value }
    this._inflight = new Map();
  }

  _cached(key, resolve) {
    const hit = this._cache.get(key);
    if (hit && Date.now() - hit.at < TOOL_CACHE_MS) return hit.value;
    const value = resolve();
    this._cache.set(key, { at: Date.now(), value });
    return value;
  }

  async _cachedAsync(key, resolveAsync) {
    const hit = this._cache.get(key);
    if (hit && Date.now() - hit.at < TOOL_CACHE_MS) return hit.value;
    let p = this._inflight.get(key);
    if (!p) {
      p = resolveAsync()
        .then((value) => {
          this._cache.set(key, { at: Date.now(), value });
          return value;
        })
        .finally(() => {
          if (this._inflight.get(key) === p) this._inflight.delete(key);
        });
      this._inflight.set(key, p);
    }
    return p;
  }

  clearCache() {
    this._cache.clear();
    this._inflight.clear();
    pathCache.clear();
  }

  ytdlp() {
    return this._cached('ytdlp', () => {
      const own = path.join(this.dir, YTDLP_ASSET);
      if (fs.existsSync(own)) return own;
      return findOnPath('yt-dlp');
    });
  }

  ytdlpAsync() {
    return this._cachedAsync('ytdlp', async () => {
      const own = path.join(this.dir, YTDLP_ASSET);
      if (await fsp.access(own).then(() => true, () => false)) return own;
      return findOnPathAsync('yt-dlp');
    });
  }

  ffmpeg() {
    return this._cached('ffmpeg', () => {
      const own = findFile(path.join(this.dir, 'ffmpeg'), WIN ? 'ffmpeg.exe' : 'ffmpeg');
      return own || findOnPath('ffmpeg');
    });
  }

  ffmpegAsync() {
    return this._cachedAsync('ffmpeg', async () => {
      const own = await findFileAsync(path.join(this.dir, 'ffmpeg'), WIN ? 'ffmpeg.exe' : 'ffmpeg');
      return own || (await findOnPathAsync('ffmpeg'));
    });
  }

  version(bin, args) {
    return new Promise((resolve) => {
      if (!bin) return resolve(null);
      execFile(bin, args, { timeout: 15000, windowsHide: true }, (err, out) =>
        resolve(err ? null : String(out).split(/\r?\n/)[0].trim())
      );
    });
  }

  async status() {
    const [ytdlp, ffmpeg] = await Promise.all([this.ytdlpAsync(), this.ffmpegAsync()]);
    const [yv, fv] = await Promise.all([this.version(ytdlp, ['--version']), this.version(ffmpeg, ['-version'])]);
    return {
      ytdlp: { path: ytdlp, version: yv, installing: this.installing.has('ytdlp') },
      ffmpeg: {
        path: ffmpeg,
        version: fv && fv.replace(/^ffmpeg version\s+/i, '').split(' ')[0],
        installing: this.installing.has('ffmpeg'),
        canInstall: WIN,
      },
    };
  }

  async _fetch(url, file, name) {
    const { res } = await request(url, { timeout: 60000 });
    if (res.statusCode !== 200) {
      res.resume();
      throw new Error(`Download of ${name} failed: HTTP ${res.statusCode}`);
    }
    const total = +res.headers['content-length'] || 0;
    const hash = crypto.createHash('sha256');
    let got = 0;
    let last = 0;
    const emit = this.emit.bind(this);
    const report = async function* (source) {
      for await (const chunk of source) {
        got += chunk.length;
        hash.update(chunk);
        if (Date.now() - last > 300) {
          last = Date.now();
          emit('progress', { name, got, total });
        }
        yield chunk;
      }
    };
    try {
      // pipeline closes the file on failure, which a manual write loop did not.
      await pipeline(res, report, fs.createWriteStream(file));
    } catch (err) {
      await fsp.rm(file, { force: true }).catch(() => {});
      throw err;
    }
    this.emit('progress', { name, got, total });
    return hash.digest('hex');
  }

  async _fetchText(url, limit = 256 * 1024) {
    const { res } = await request(url, { timeout: 30000 });
    if (res.statusCode !== 200) {
      res.resume();
      throw new Error(`HTTP ${res.statusCode}`);
    }
    let text = '';
    for await (const chunk of res) {
      text += chunk;
      if (text.length > limit) {
        res.destroy();
        throw new Error('checksum list is too large');
      }
    }
    return text;
  }

  /** Download `url` to `file` and refuse it unless its SHA-256 matches the published list. */
  async _fetchVerified(url, file, name, sumsUrl, asset) {
    let expected;
    try {
      expected = checksumFor(await this._fetchText(sumsUrl), asset);
    } catch (err) {
      throw new Error(`Could not get the checksum list for ${name}: ${err.message}`);
    }
    if (!expected) throw new Error(`No published checksum for ${asset}`);
    const actual = await this._fetch(url, file, name);
    if (actual !== expected) {
      await fsp.rm(file, { force: true }).catch(() => {});
      throw new Error(`Checksum mismatch for ${name}: the download was damaged or replaced (try again later)`);
    }
  }

  async install(name) {
    if (this.installing.has(name)) throw new Error(`${name} is already being installed`);
    this.installing.add(name);
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      if (name === 'ytdlp') {
        const target = path.join(this.dir, YTDLP_ASSET);
        await this._fetchVerified(YTDLP_URL, target + '.tmp', 'ytdlp', YTDLP_SUMS_URL, YTDLP_ASSET);
        await fsp.rename(target + '.tmp', target);
        if (!WIN) await fsp.chmod(target, 0o755);
        this.clearCache();
      } else if (name === 'ffmpeg') {
        if (!WIN) throw new Error('Install ffmpeg with your package manager');
        const zip = path.join(this.dir, 'ffmpeg.zip');
        const dest = path.join(this.dir, 'ffmpeg');
        await this._fetchVerified(FFMPEG_URL, zip, 'ffmpeg', FFMPEG_SUMS_URL, FFMPEG_ASSET);
        try {
          await fsp.rm(dest, { recursive: true, force: true });
          await fsp.mkdir(dest, { recursive: true });
          // Windows 10 1803+ ships bsdtar, which reads zip files.
          await new Promise((resolve, reject) =>
            execFile('tar', ['-xf', zip, '-C', dest], { windowsHide: true }, (e) => (e ? reject(e) : resolve()))
          );
        } catch (err) {
          await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
          throw err;
        } finally {
          await fsp.rm(zip, { force: true }).catch(() => {});
        }
        this.clearCache();
        if (!this.ffmpeg()) throw new Error('ffmpeg.exe not found in the downloaded archive');
      } else {
        throw new Error(`Unknown tool ${name}`);
      }
    } finally {
      this.installing.delete(name);
    }
    return this.status();
  }

  async updateYtdlp() {
    const bin = this.ytdlp();
    if (!bin) throw new Error('yt-dlp is not installed');
    const own = path.resolve(bin).startsWith(path.resolve(this.dir));
    if (!own) throw new Error(`yt-dlp at ${bin} is managed outside Rea DM; update it there (for example winget upgrade yt-dlp)`);
    return new Promise((resolve, reject) =>
      execFile(bin, ['-U'], { timeout: 120000, windowsHide: true }, (e, out) => (e ? reject(e) : resolve(String(out).trim())))
    );
  }
}

// ---------- helpers ----------

function assertWebUrl(url) {
  const u = new URL(String(url || ''));
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https addresses can be downloaded');
  return u.href;
}

/** Netscape cookies.txt from chrome.cookies objects. */
function netscapeCookies(list) {
  const clean = (s) => String(s ?? '').replace(/[\t\r\n]/g, ' ');
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of list || []) {
    if (!c || !c.name || !c.domain) continue;
    const domain = clean(c.domain);
    lines.push(
      [
        (c.httpOnly ? '#HttpOnly_' : '') + domain,
        domain.startsWith('.') ? 'TRUE' : 'FALSE',
        clean(c.path || '/'),
        c.secure ? 'TRUE' : 'FALSE',
        Math.max(0, Math.floor(c.expirationDate || 0)),
        clean(c.name),
        clean(c.value),
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

const num = (v) => (v === undefined || v === null || v === 'NA' || v === 'None' || v === '' ? null : Number(v));

/** Parse one line of our --progress-template output. */
function parseProgress(line) {
  if (!line.startsWith(MARK)) return null;
  const [status, downloaded, total, estimate, speed, fmt] = line.slice(MARK.length).split('|');
  return {
    status,
    downloaded: num(downloaded) || 0,
    total: num(total) || num(estimate) || 0,
    speed: num(speed) || 0,
    format: fmt && fmt !== 'NA' ? fmt : '',
  };
}

const fsize = (f) => f.filesize || f.filesize_approx || 0;

/** Quality choices for a yt-dlp info JSON. */
function buildOptions(info, hasFfmpeg) {
  const formats = (info.formats || []).filter((f) => !f.has_drm);
  if (!formats.length && info.url) return [{ label: 'Original', format: 'best', size: fsize(info) }];
  if (!formats.length) return [];

  const video = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height);
  const audio = formats.filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  const muxed = video.filter((f) => f.acodec && f.acodec !== 'none');
  const bestAudio = audio.reduce((b, f) => ((f.abr || f.tbr || 0) > (b?.abr || b?.tbr || 0) ? f : b), null);
  const pool = hasFfmpeg ? video : muxed;
  const heights = [...new Set(pool.map((f) => f.height))].sort((a, b) => b - a).slice(0, 7);

  const opts = heights.map((h) => {
    const atH = pool.filter((f) => f.height === h);
    const best = atH.reduce((b, f) => ((f.tbr || 0) > (b.tbr || 0) ? f : b), atH[0]);
    const fps = best.fps && best.fps > 30 ? Math.round(best.fps) : '';
    const needsAudio = !(best.acodec && best.acodec !== 'none');
    return {
      label: `${h}p${fps}`,
      format: hasFfmpeg ? `bv*[height<=${h}]+ba/b[height<=${h}]` : `b[height<=${h}]`,
      // Unknown video size: show no estimate rather than just the audio part.
      size: fsize(best) ? fsize(best) + (needsAudio && bestAudio ? fsize(bestAudio) : 0) : 0,
      ext: hasFfmpeg && needsAudio ? 'mp4/mkv' : best.ext,
    };
  });
  if (!opts.length) opts.push({ label: 'Best available', format: hasFfmpeg ? 'bv*+ba/b' : 'b', size: 0 });
  if (bestAudio) {
    opts.push({ label: `Audio only (${bestAudio.ext})`, format: 'ba[ext=m4a]/ba', size: fsize(bestAudio), ext: bestAudio.ext, audio: true });
  }
  return opts;
}

function baseArgs(r, ctx) {
  const a = ['--no-playlist', '--no-colors', '--windows-filenames', '--no-mtime'];
  const proxyUrl = ctx?.proxyUrlFor?.(r.url) || r.proxyUrl || '';
  if (proxyUrl) a.push('--proxy', proxyUrl);
  if (r.referer) a.push('--referer', r.referer);
  if (r.userAgent) a.push('--user-agent', r.userAgent);
  // Browser TLS fingerprint (curl_cffi); set after a plain handshake was intercepted.
  if (r.impersonate) a.push('--impersonate', 'chrome');
  if (r.genericImpersonate) a.push('--extractor-args', 'generic:impersonate');
  const ffmpeg = ctx?.tools?.ffmpeg();
  if (ffmpeg) a.push('--ffmpeg-location', ffmpeg);
  return a;
}

/**
 * yt-dlp output name. The title chosen in the dialog wins over the site's title;
 * the [id] tag stays so cleanup() can find partial files.
 */
function outputTemplate(title) {
  const t = String(title || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150)
    .replace(/[. ]+$/, '');
  return `${t ? t.replace(/%/g, '%%') : '%(title).150B'} [%(id)s].%(ext)s`;
}

// Some ISP filters match the SNI of Python's TLS handshake and answer with their own
// certificate. A browser-like handshake (--impersonate) usually gets through.
const TLS_BLOCKED = /CERTIFICATE_VERIFY_FAILED|Hostname mismatch|SSL: WRONG_VERSION_NUMBER|UNEXPECTED_EOF_WHILE_READING|EOF occurred in violation of protocol/i;
const CLOUDFLARE_CHALLENGE = /Cloudflare anti-bot challenge|--extractor-args\s+["']?generic:impersonate/i;
const IMPERSONATION_UNAVAILABLE = /impersonat.{0,100}(?:not available|unavailable|not supported|unsupported)|(?:no|none).{0,60}impersonat.{0,40}targets?|curl_cffi.{0,60}(?:not installed|unavailable|missing)/i;

/** Retry each diagnosed network failure once; keep successful options for downloads and resumes. */
async function withNetworkFallback(r, fn) {
  // Each retry sets one flag, so even a changing error cannot loop indefinitely.
  for (;;) {
    try {
      return await fn(r);
    } catch (err) {
      if (!r.genericImpersonate && CLOUDFLARE_CHALLENGE.test(err.message)) {
        r.genericImpersonate = true;
        continue;
      }
      if (!r.impersonate && TLS_BLOCKED.test(err.message)) {
        r.impersonate = true;
        continue;
      }
      if ((r.impersonate || r.genericImpersonate) && IMPERSONATION_UNAVAILABLE.test(err.message)) {
        throw new Error('This yt-dlp build cannot impersonate a browser. Install or update the official yt-dlp build from Options → Video.');
      }
      if (r.genericImpersonate && CLOUDFLARE_CHALLENGE.test(err.message)) {
        throw new Error('Cloudflare still blocks this page after browser impersonation. Play the video in Chrome, then select a detected stream in the Rea DM extension.');
      }
      throw err;
    }
  }
}

function runJson(bin, args, timeout = 90000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: JSON_MAX_BUFFER, windowsHide: true }, (err, out, errOut) => {
      if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new Error('yt-dlp returned too much data for one video'));
      if (err) {
        const msg = String(errOut || '').split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() || err.message;
        return reject(new Error(msg.replace(/^ERROR:\s*/, '')));
      }
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error('yt-dlp returned unreadable output'));
      }
    });
  });
}

const COOKIE_FILE = /^rdm-cookies-.+\.txt$/;
const activeCookieFiles = new Set(); // live temp cookie files created by this process

/**
 * withCookieFile cleans up after itself unless the app is killed. These files
 * hold live sessions, so clear what a crash left. yt-dlp reads them when it
 * starts, so anything an hour old belongs to no running job.
 */
async function sweepCookieFiles(dir = os.tmpdir(), maxAgeMs = 3600000) {
  const names = await fsp.readdir(dir).catch(() => []);
  for (const name of names) {
    if (!COOKIE_FILE.test(name)) continue;
    const file = path.join(dir, name);
    const stat = await fsp.stat(file).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > maxAgeMs) await fsp.rm(file, { force: true }).catch(() => {});
  }
}

/** Synchronously remove any cookie temp files still open when the app exits. */
function cleanupActiveCookieFilesSync() {
  for (const file of activeCookieFiles) {
    try {
      fs.rmSync(file, { force: true });
    } catch {} // already gone, or locked on Windows: the next start sweeps it
  }
  activeCookieFiles.clear();
}

async function withCookieFile(cookies, fn) {
  if (!cookies?.length) return fn(null);
  const file = path.join(os.tmpdir(), `rdm-cookies-${crypto.randomUUID()}.txt`);
  activeCookieFiles.add(file);
  try {
    await fsp.writeFile(file, netscapeCookies(cookies), { mode: 0o600 });
    return await fn(file);
  } finally {
    activeCookieFiles.delete(file);
    await fsp.rm(file, { force: true }).catch(() => {});
  }
}

function looksLikePlaylist(url) {
  try {
    const u = new URL(url);
    return (
      u.pathname.includes('/playlist') ||
      u.pathname.includes('/sets/') ||
      (u.searchParams.has('list') && !u.searchParams.has('v'))
    );
  } catch {
    return false;
  }
}

function playlistEntries(info, fallbackUrl) {
  const raw = Array.isArray(info.entries) ? info.entries : [];
  const out = [];
  for (const e of raw) {
    if (!e) continue;
    const entryUrl =
      (typeof e.webpage_url === 'string' && /^https?:/i.test(e.webpage_url) && e.webpage_url) ||
      (typeof e.url === 'string' && /^https?:/i.test(e.url) && e.url) ||
      (e.id && /youtube/i.test(info.extractor_key || info.extractor || fallbackUrl)
        ? `https://www.youtube.com/watch?v=${encodeURIComponent(e.id)}`
        : '');
    if (!entryUrl) continue;
    out.push({
      url: entryUrl,
      id: e.id || '',
      title: String(e.title || e.id || entryUrl).trim(),
      duration: Number(e.duration) || 0,
    });
    if (out.length >= 500) break;
  }
  return out;
}

function defaultPlaylistOptions(hasFfmpeg) {
  const heights = hasFfmpeg ? [2160, 1440, 1080, 720, 480, 360] : [720, 480, 360];
  const opts = heights.map((h) => ({
    label: `Up to ${h}p`,
    format: hasFfmpeg ? `bv*[height<=${h}]+ba/b[height<=${h}]` : `b[height<=${h}]`,
    size: 0,
    ext: hasFfmpeg ? 'mp4/mkv' : 'mp4',
  }));
  opts.unshift({ label: 'Best available', format: hasFfmpeg ? 'bv*+ba/b' : 'b', size: 0, ext: hasFfmpeg ? 'mp4/mkv' : 'mp4' });
  opts.push({ label: 'Audio only', format: 'ba[ext=m4a]/ba', size: 0, ext: 'm4a', audio: true });
  return opts;
}

/** Ask yt-dlp what it can get from a page or stream URL (single video or playlist). */
async function mediaInfo(tools, input) {
  const bin = tools.ytdlp();
  if (!bin) throw Object.assign(new Error('yt-dlp is not installed'), { code: 'NO_YTDLP' });
  const url = assertWebUrl(input.url);
  const opts = { ...input };
  const wantPlaylist = !!input.allowPlaylist || looksLikePlaylist(url);
  return withCookieFile(input.cookieList, async (cookieFile) => {
    const info = await withNetworkFallback(opts, (o) => {
      const base = baseArgs(o, { tools });
      const args = wantPlaylist
        ? ['-J', '--flat-playlist', '--no-warnings', ...base.filter((x) => x !== '--no-playlist')]
        : ['-J', '--no-warnings', ...base];
      if (cookieFile) args.push('--cookies', cookieFile);
      args.push('--', url);
      return runJson(bin, args);
    });
    const hasFfmpeg = !!tools.ffmpeg();
    if (info._type === 'playlist') {
      const entries = playlistEntries(info, url);
      if (!entries.length) throw new Error('This playlist has no downloadable videos');
      return {
        isPlaylist: true,
        url,
        title: info.title || info.id || 'Playlist',
        id: info.id || '',
        site: info.extractor_key || info.extractor || '',
        impersonate: !!opts.impersonate,
        genericImpersonate: !!opts.genericImpersonate,
        hasFfmpeg,
        entries,
        options: defaultPlaylistOptions(hasFfmpeg),
      };
    }
    const drmOnly = (info.formats || []).length && (info.formats || []).every((f) => f.has_drm);
    if (drmOnly) throw new Error('This video is DRM protected and cannot be downloaded');
    const subKeys = [
      ...Object.keys(info.subtitles || {}),
      ...Object.keys(info.automatic_captions || {}),
    ];
    const subtitleLangs = [...new Set(subKeys.filter((k) => k && k !== 'live_chat'))].slice(0, 30);
    return {
      url,
      title: info.title || info.id || 'video',
      id: info.id,
      site: info.extractor_key || info.extractor || '',
      uploader: info.uploader || info.channel || '',
      thumbnail: /^https?:\/\//i.test(info.thumbnail || '') ? info.thumbnail : '',
      subtitleLangs,
      duration: info.duration || 0,
      isLive: !!info.is_live,
      impersonate: !!opts.impersonate,
      genericImpersonate: !!opts.genericImpersonate,
      hasFfmpeg,
      options: buildOptions(info, hasFfmpeg),
    };
  });
}

const MAX_LINE_BUF = 64 * 1024;
const SPACE_MARGIN = 16 * 1024 * 1024;

async function ensureDiskSpace(dir, needed) {
  if (!(needed > 0) || typeof fsp.statfs !== 'function') return;
  let free;
  try {
    const s = await fsp.statfs(dir);
    free = Number(s.bavail) * Number(s.bsize);
  } catch {
    return;
  }
  if (Number.isFinite(free) && free < needed + SPACE_MARGIN) {
    const mb = (n) => `${Math.ceil(n / 1048576)} MB`;
    throw new Error(`Not enough disk space: ${mb(needed)} needed, ${mb(free)} free`);
  }
}

/**
 * Splits a UTF-8 stream into lines while bounding memory: a line longer than
 * maxBytes without a newline is discarded until the next newline arrives.
 */
function createLineReader(onLine, maxBytes = MAX_LINE_BUF) {
  let buf = '';
  let dropping = false;
  return {
    push(chunk) {
      let s = String(chunk);
      if (dropping) {
        const nl = s.indexOf('\n');
        if (nl < 0) return;
        dropping = false;
        s = s.slice(nl + 1);
      }
      buf += s;
      let start = 0;
      let i;
      while ((i = buf.indexOf('\n', start)) >= 0) {
        let line = buf.slice(start, i);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        onLine(line);
        start = i + 1;
      }
      if (start > 0) buf = buf.slice(start);
      if (buf.length > maxBytes) {
        buf = '';
        dropping = true;
      }
    },
    end() {
      if (buf && !dropping) onLine(buf.replace(/\r$/, ''));
      buf = '';
      dropping = false;
    },
    buffered() {
      return buf.length;
    },
  };
}

// ---------- job ----------

/**
 * One yt-dlp download. Same surface as Download (start, pause, events
 * update/done/failed, r, running, speed) so the manager treats both alike.
 */
class MediaJob extends EventEmitter {
  constructor(record, ctx = {}) {
    super();
    this.r = record;
    this.ctx = ctx;
    this.proc = null;
    this.speed = 0;
    this._stopping = false;
    this._active = false; // true from start(), before the process exists
  }

  get id() {
    return this.r.id;
  }

  get running() {
    return this._active;
  }

  _finish() {
    this.proc = null;
    this.speed = 0;
    this._active = false;
  }

  get workers() {
    return { size: this.proc ? 1 : 0 };
  }

  partPath() {
    return null;
  }

  finalPath() {
    return this.r.filePath || path.join(this.r.dir, this.r.filename);
  }

  sampleSpeed() {
    return this.speed;
  }

  setSpeedLimit(bytesPerSec) {
    this.r.speedLimit = bytesPerSec; // applied on the next start
  }

  _set(patch) {
    Object.assign(this.r, patch);
    this.emit('update', this);
  }

  args(cookieFile, r = this.r) {
    const a = [
      ...baseArgs(r, this.ctx),
      '--continue',
      '--newline',
      '--progress',
      '--progress-template',
      `download:${MARK}%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(info.format_id)s`,
      '--print',
      `after_move:${MARK}FILE|%(filepath)s`,
      '-f',
      r.format || 'bv*+ba/b',
      '-N',
      String(Math.max(1, Math.min(16, r.connections || 4))),
      '--http-chunk-size',
      '10M',
      '-P',
      r.dir,
      '-o',
      outputTemplate(r.title),
    ];
    const limit = r.speedLimit || this.ctx.globalLimiter?.rate || 0;
    if (limit > 0) a.push('-r', String(Math.max(1024, Math.floor(limit))));
    const codecMap = { h264: 'vcodec:h264', vp9: 'vcodec:vp9', av1: 'vcodec:av01' };
    const sortSpec = ['res', codecMap[String(r.codec || '').toLowerCase()] || '', 'ext:mp4:m4a'].filter(Boolean).join(',');
    a.push('-S', sortSpec);
    const hasFfmpeg = !!this.ctx.tools?.ffmpeg();
    const audioFmt = String(r.audioFormat || '').toLowerCase();
    if (['mp3', 'flac', 'opus', 'm4a', 'wav'].includes(audioFmt) && hasFfmpeg) {
      a.push('-x', '--audio-format', audioFmt);
    } else if (hasFfmpeg) {
      a.push('--merge-output-format', 'mp4/mkv');
    }
    if (r.embedSubs) {
      a.push('--write-subs', '--write-auto-subs');
      if (r.subLangs) a.push('--sub-langs', String(r.subLangs).slice(0, 120));
      if (hasFfmpeg) a.push('--embed-subs');
    }
    if (r.embedMetadata && hasFfmpeg) a.push('--embed-metadata');
    if (r.embedThumbnail && hasFfmpeg) a.push('--embed-thumbnail');
    if (r.embedChapters && hasFfmpeg) a.push('--embed-chapters');
    if (r.sponsorblock && typeof r.sponsorblock === 'string') {
      a.push('--sponsorblock-remove', r.sponsorblock.slice(0, 120));
    }
    if (r.clipRange && /^\*?[\d:.]+-[\d:.]+$/.test(String(r.clipRange).trim())) {
      const range = String(r.clipRange).trim();
      a.push('--download-sections', range.startsWith('*') ? range : `*${range}`);
    }
    if (r.liveFromStart) a.push('--live-from-start');
    if (cookieFile) a.push('--cookies', cookieFile);
    a.push('--', r.url);
    return a;
  }

  async start() {
    if (this.running || this.r.status === 'completed') return;
    const bin = this.ctx.tools?.ytdlp();
    if (!bin) return this._set({ status: 'error', error: 'yt-dlp is not installed (Options → Video)' });
    this._stopping = false;
    this._active = true;
    this.r.phase = '';
    this._set({ status: 'connecting', error: null });
    await fsp.mkdir(this.r.dir, { recursive: true }).catch(() => {}); // if it really is missing, yt-dlp reports the folder error itself
    const cookies = this.ctx.useCookies ? this.r.cookieList : null;
    try {
      await ensureDiskSpace(this.r.dir, this.r.estimate || 0);
      await withCookieFile(cookies, (file) =>
        withNetworkFallback(this.r, (r) => this._run(bin, this.args(file, r)))
      );
    } catch (err) {
      this._finish();
      this.r.phase = '';
      if (this._stopping) return this._set({ status: 'paused' });
      this._set({ status: 'error', error: err.message, lastTry: Date.now() });
      this.emit('failed', this, err);
      return;
    }
    this._finish();
    this.r.phase = '';
    if (this._stopping) return this._set({ status: 'paused' });
    if (Array.isArray(this.r.subtitles) && this.r.subtitles.length && this.r.filePath) {
      this._set({ phase: 'merging' });
      await attachExternalSubtitles(this.r, this.ctx.tools?.ffmpeg()).catch(() => {}); // best-effort subtitle fusion; video stays complete
      this.r.phase = '';
    }
    this._set({ status: 'completed', completedAt: Date.now(), downloaded: Math.max(this.r.downloaded, this.r.size) });
    this.emit('done', this);
  }

  _run(bin, args) {
    const r = this.r;
    return new Promise((resolve, reject) => {
      if (this._stopping) return resolve(); // paused before yt-dlp was launched
      const p = spawn(bin, args, { windowsHide: true });
      this.proc = p;
      let base = 0; // bytes of formats already finished (video before audio)
      let lastFmt = null;
      let lastBytes = 0;
      let errLine = '';
      const onLine = (line) => {
        if (line.startsWith(`${MARK}FILE|`)) {
          const file = line.slice(MARK.length + 5).trim();
          r.filePath = file;
          r.filename = path.basename(file);
          r.dir = path.dirname(file);
          return;
        }
        if (/^\[(Merger|ExtractAudio|Fixup|VideoConvertor|ModifyChapters)/i.test(line)) {
          if (r.phase !== 'merging') {
            this.speed = 0;
            this._set({ phase: 'merging' });
          }
          return;
        }
        const pr = parseProgress(line);
        if (!pr) return;
        if (lastFmt !== null && (pr.format !== lastFmt || pr.downloaded < lastBytes)) base += lastBytes;
        lastFmt = pr.format;
        lastBytes = pr.downloaded;
        const total = Math.max(r.estimate || 0, base + pr.total);
        this.speed = pr.speed;
        Object.assign(r, { status: 'downloading', downloaded: base + pr.downloaded, size: total > 0 ? total : -1 });
        if (pr.status === 'finished') this.speed = 0;
      };
      const lines = createLineReader(onLine);
      const errLines = createLineReader((l) => {
        if (/^ERROR:/.test(l)) errLine = l.replace(/^ERROR:\s*/, '').slice(0, 1024);
      });
      p.stdout.setEncoding('utf8');
      p.stderr.setEncoding('utf8');
      p.stdout.on('data', (chunk) => lines.push(chunk));
      p.stderr.on('data', (chunk) => errLines.push(chunk));
      p.on('error', (err) => {
        if (err.code === 'ENOENT') this.ctx.tools?.clearCache?.();
        reject(err);
      });
      p.on('close', (code) => {
        lines.end();
        errLines.end();
        if (code === 0) resolve();
        else reject(new Error(errLine || `yt-dlp exited with code ${code}`));
      });
      this._set({ status: 'downloading' });
    });
  }

  pause() {
    if (!this._active) return;
    this._stopping = true;
    const p = this.proc;
    if (!p) return;
    // For live stream recordings, try graceful SIGINT first so container headers finalize before forced kill.
    if (this.r.isLive && !WIN) {
      try {
        p.kill('SIGINT');
      } catch {} // process may already have exited
      const force = setTimeout(() => {
        try {
          if (this.proc === p) p.kill('SIGTERM');
        } catch {} // process already exited gracefully
      }, 3000);
      force.unref?.();
      return;
    }
    // yt-dlp may have ffmpeg running as a child: end the whole tree.
    if (WIN) execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else p.kill('SIGTERM');
  }

  /** Last-resort synchronous tree kill used during app exit so yt-dlp/ffmpeg are never orphaned. */
  killSync() {
    this._stopping = true;
    const p = this.proc;
    if (!p || !p.pid) return;
    try {
      if (WIN) spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true });
      else p.kill('SIGKILL');
    } catch {} // the process already exited
    this.proc = null;
  }

  async cleanup() {
    // Remove partial files yt-dlp left for this video id.
    if (!this.r.videoId || !this.r.dir) return;
    const tag = `[${this.r.videoId}]`;
    let names = [];
    try {
      names = await fsp.readdir(this.r.dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n.includes(tag) && /\.(part|ytdl)$|\.part-Frag\d+|\.f\d+\.|\.temp\./.test(n)) {
        await fsp.rm(path.join(this.r.dir, n), { force: true }).catch(() => {});
      }
    }
  }
}

function buildMuxArgs(videoPath, subPaths, outPath) {
  const ext = path.extname(outPath || videoPath).toLowerCase();
  const subCodec = ext === '.mp4' || ext === '.mov' || ext === '.m4v' ? 'mov_text' : ext === '.webm' ? 'webvtt' : 'srt';
  const args = ['-y', '-i', videoPath];
  for (const s of subPaths) args.push('-i', s);
  args.push('-map', '0');
  for (let i = 0; i < subPaths.length; i++) args.push('-map', String(i + 1));
  args.push('-c', 'copy', '-c:s', subCodec, outPath);
  return args;
}

/** Download external subtitle tracks (.vtt/.srt) and mux them via ffmpeg (or leave matching sidecars). */
async function attachExternalSubtitles(record, ffmpegBin) {
  const subs = (Array.isArray(record.subtitles) ? record.subtitles : [])
    .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
    .slice(0, 6);
  if (!subs.length || !record.filePath) return { muxed: false, saved: [] };
  const dir = path.dirname(record.filePath);
  const ext = path.extname(record.filePath);
  const base = path.basename(record.filePath, ext);
  const saved = [];
  for (let i = 0; i < subs.length; i++) {
    try {
      const subUrl = subs[i].url;
      const { res } = await request(subUrl, { referer: record.referer || '', userAgent: record.userAgent || '', timeout: 15000 });
      if (res.statusCode >= 400) {
        res.resume();
        continue;
      }
      const chunks = [];
      let total = 0;
      for await (const c of res) {
        total += c.length;
        if (total > 5 * 1024 * 1024) {
          res.destroy();
          break;
        }
        chunks.push(c);
      }
      if (!chunks.length) continue;
      const subExt = /\.srt(\?|$)/i.test(subUrl) ? '.srt' : '.vtt';
      const tag = subs.length === 1 ? '' : `.sub${i + 1}`;
      const subFile = path.join(dir, `${base}${tag}${subExt}`);
      await fsp.writeFile(subFile, Buffer.concat(chunks));
      saved.push(subFile);
    } catch {} // one bad subtitle URL must not block others or fail the video
  }
  if (!saved.length) return { muxed: false, saved };
  if (!ffmpegBin || !/\.(mp4|mkv|webm|mov|m4v)$/i.test(ext)) {
    return { muxed: false, saved };
  }
  const tmpOut = path.join(dir, `${base}.rdmmux${ext}`);
  const muxArgs = buildMuxArgs(record.filePath, saved, tmpOut);
  const ok = await new Promise((resolve) => {
    execFile(ffmpegBin, muxArgs, { timeout: 120000, windowsHide: true }, (err) => resolve(!err));
  });
  if (ok) {
    try {
      await fsp.rename(tmpOut, record.filePath);
      for (const s of saved) await fsp.rm(s, { force: true }).catch(() => {}); // sidecar already embedded
      return { muxed: true, saved: [] };
    } catch {} // keep sidecars if atomic replace failed
  }
  await fsp.rm(tmpOut, { force: true }).catch(() => {}); // clean failed mux artifact
  return { muxed: false, saved };
}

module.exports = { MediaTools, MediaJob, checksumFor, mediaInfo, buildOptions, buildMuxArgs, attachExternalSubtitles, parseProgress, netscapeCookies, assertWebUrl, sweepCookieFiles, cleanupActiveCookieFilesSync, createLineReader, looksLikePlaylist, playlistEntries, defaultPlaylistOptions, MARK };
