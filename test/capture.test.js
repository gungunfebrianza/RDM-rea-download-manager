'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { startCaptureServer } = require('../src/main/capture-server');
const { listening } = require('./helpers');

test('capture server accepts the extension and rejects web pages', async (t) => {
  const got = [];
  const server = startCaptureServer(
    0,
    {
      ping: () => ({ app: 'rea-dm' }),
      add: async (item) => (got.push(item), { ok: true }),
      links: async () => ({ ok: true }),
    },
    () => {} // listening() below rejects with the same error
  );
  const port = await listening(server);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${port}`;
  const post = (origin, body, type = 'application/json') =>
    fetch(`${base}/add`, { method: 'POST', headers: { 'Content-Type': type, ...(origin ? { Origin: origin } : {}) }, body });

  assert.strictEqual((await fetch(`${base}/ping`)).status, 200);
  assert.strictEqual((await post('chrome-extension://abcdef', JSON.stringify({ url: 'https://x/y.zip' }))).status, 200);
  assert.strictEqual((await post('https://evil.example', JSON.stringify({ url: 'https://x/z.zip' }))).status, 403);
  assert.strictEqual((await post('chrome-extension://abcdef', 'url=1', 'text/plain')).status, 415);
  assert.deepStrictEqual(got.map((g) => g.url), ['https://x/y.zip']);
});
