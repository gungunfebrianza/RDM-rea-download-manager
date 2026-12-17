'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { Manager } = require('../src/core/manager');

const challenge = '[generic] Got HTTP Error 403 caused by Cloudflare anti-bot challenge; try again with --extractor-args "generic:impersonate"';
const video = { id: 'test', title: 'Test', formats: [{ height: 720, vcodec: 'avc1', acodec: 'aac', ext: 'mp4' }] };
const tools = { ytdlp: () => 'yt-dlp', ffmpeg: () => null };

// Replace only the subprocess boundary: exercise the complete metadata/argument path.
function mediaWithReplies(replies) {
  const filename = path.join(__dirname, '..', 'src', 'core', 'media.js');
  const realRequire = createRequire(filename);
  const calls = [];
  const exports = {};
  const context = {
    module: { exports }, exports, process, Buffer, URL, console, setTimeout, clearTimeout,
    require(name) {
      if (name !== 'node:child_process') return realRequire(name);
      return {
        ...realRequire(name),
        execFile(_bin, args, _opts, callback) {
          calls.push(args);
          const reply = replies.shift();
          if (reply instanceof Error) callback(reply, '', `ERROR: ${reply.message}`);
          else callback(null, JSON.stringify(reply), '');
        },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return { ...context.module.exports, calls };
}

test('Cloudflare metadata error retries once with generic impersonation and preserves it for the download', async () => {
  const media = mediaWithReplies([new Error(challenge), video]);
  const info = await media.mediaInfo(tools, { url: 'https://page.example/watch', referer: 'https://player.example/' });
  assert.equal(media.calls.length, 2);
  assert.equal(media.calls[0].includes('--extractor-args'), false, 'ordinary requests keep their existing behavior');
  const retry = media.calls[1];
  assert.equal(retry[retry.indexOf('--extractor-args') + 1], 'generic:impersonate');
  assert.equal(retry.includes('--impersonate'), false, 'only the generic extractor needs impersonation');
  assert.equal(info.genericImpersonate, true);
  const job = new media.MediaJob({ ...info, dir: 'downloads', referer: 'https://player.example/' }, { tools });
  const args = job.args(null);
  assert.equal(args[args.indexOf('--extractor-args') + 1], 'generic:impersonate');
  assert.equal(args[args.indexOf('--referer') + 1], 'https://player.example/');
  assert.equal(args.at(-2), '--');
});

test('ordinary 403 is not retried as a Cloudflare challenge', async () => {
  const media = mediaWithReplies([new Error('HTTP Error 403: Forbidden')]);
  await assert.rejects(media.mediaInfo(tools, { url: 'https://page.example/watch' }), /403: Forbidden/);
  assert.equal(media.calls.length, 1);
});

test('a repeated Cloudflare challenge stops after one retry with stream-selection guidance', async () => {
  const media = mediaWithReplies([new Error(challenge), new Error(challenge)]);
  await assert.rejects(media.mediaInfo(tools, { url: 'https://page.example/watch' }), /still blocks.*detected stream/);
  assert.equal(media.calls.length, 2);
});

test('missing impersonation support explains how to update yt-dlp', async () => {
  const media = mediaWithReplies([new Error(challenge), new Error('Impersonation target chrome is not available')]);
  await assert.rejects(media.mediaInfo(tools, { url: 'https://page.example/watch' }), /Options → Video/);
  assert.equal(media.calls.length, 2);
});

test('TLS interception still retries with Chrome impersonation', async () => {
  const media = mediaWithReplies([new Error('CERTIFICATE_VERIFY_FAILED'), video]);
  const info = await media.mediaInfo(tools, { url: 'https://page.example/watch' });
  assert.equal(info.impersonate, true);
  const args = media.calls[1];
  assert.equal(args[args.indexOf('--impersonate') + 1], 'chrome');
});

test('a saved Cloudflare option is reused without another plain request, including playlists', async () => {
  const media = mediaWithReplies([{ _type: 'playlist', id: 'list', entries: [{ id: '1', url: 'https://page.example/video' }] }]);
  const info = await media.mediaInfo(tools, { url: 'https://page.example/list', allowPlaylist: true, genericImpersonate: true });
  assert.equal(info.isPlaylist, true);
  assert.equal(info.genericImpersonate, true);
  assert.equal(media.calls.length, 1);
  assert.ok(media.calls[0].includes('generic:impersonate'));
});

test('queued media retains generic impersonation across save and reload', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-cf-'));
  const manager = new Manager({ dataDir: dir, downloadDir: dir });
  t.after(() => {
    clearTimeout(manager._saveTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const added = manager.addMedia({ url: 'https://page.example/watch', genericImpersonate: true, start: 'later' });
  manager.flush();
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8'));
  const saved = records.find((record) => record.id === added.id);
  assert.equal(saved.genericImpersonate, true);
  const { MediaJob } = require('../src/core/media');
  const resumed = new MediaJob(saved, { tools });
  assert.ok(resumed.args(null).includes('generic:impersonate'));
});
