'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { sanitizeFilename } = require('../src/core/http');
const { extractUrls } = require('../src/core/rules');
const { MediaJob } = require('../src/core/media');

test('sanitizeFilename keeps the extension when shortening', () => {
  const out = sanitizeFilename('a'.repeat(250) + '.mp4');
  assert.ok(out.endsWith('.mp4'), out);
  assert.ok(out.length <= 200);
});

test('sanitizeFilename avoids Windows device names', () => {
  assert.strictEqual(sanitizeFilename('CON.txt'), '_CON.txt');
  assert.strictEqual(sanitizeFilename('nul'), '_nul');
  assert.strictEqual(sanitizeFilename('console.txt'), 'console.txt');
  assert.strictEqual(sanitizeFilename('a<b>.zip'), 'a_b_.zip');
  assert.strictEqual(sanitizeFilename('...'), 'download');
});

test('extractUrls drops surrounding punctuation but keeps balanced brackets', () => {
  assert.deepStrictEqual(extractUrls('get it (https://ex.com/f/file.zip), ok'), ['https://ex.com/f/file.zip']);
  assert.deepStrictEqual(extractUrls('link: https://ex.com/a.mp4.'), ['https://ex.com/a.mp4']);
  assert.deepStrictEqual(extractUrls('https://ex.com/File_(1).zip'), ['https://ex.com/File_(1).zip']);
  assert.deepStrictEqual(extractUrls('see https://ex.com/a.zip and https://ex.com/a.zip!'), ['https://ex.com/a.zip']);
});

test('media output name uses the chosen title, escapes %, keeps the id tag', () => {
  const name = (title) => {
    const a = new MediaJob({ url: 'https://ex.com/v.m3u8', dir: '.', title }).args(null);
    return a[a.indexOf('-o') + 1];
  };
  assert.strictEqual(name('My clip: 100% <live>'), 'My clip_ 100%% _live_ [%(id)s].%(ext)s');
  assert.strictEqual(name(''), '%(title).150B [%(id)s].%(ext)s');
  assert.strictEqual(name(undefined), '%(title).150B [%(id)s].%(ext)s');
});
