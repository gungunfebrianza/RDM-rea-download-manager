'use strict';

// Limiter tests on fake timers (node:test mock.timers). Real timers made these
// slow, timing-sensitive, and dependent on the Node version: the limiter's timers
// are unref'd, so on Node 22 the event loop could empty mid-wait and the test was
// cancelled. With fake time the tests also check exact pacing.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Limiter } = require('../src/core/limiter');

function useFakeTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
}

// Let promise callbacks run after timers fire. setImmediate is not mocked.
const settle = () => new Promise((r) => setImmediate(r));

/** Advance fake time in small steps so each refill timer fires when due. */
async function advance(t, ms, step = 1) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(step);
    await settle();
  }
}

function track(promise) {
  const state = { done: false };
  promise.then(() => (state.done = true));
  return state;
}

test('serves waiters in FIFO order at the configured rate', async (t) => {
  useFakeTime(t);
  const lim = new Limiter(1000); // 1000 B/s
  await lim.take(1000); // empty the initial bucket

  const order = [];
  const all = [1, 2, 3].map((n) => lim.take(100).then(() => order.push(n)));
  await settle();
  assert.deepEqual(order, []);

  await advance(t, 99);
  assert.deepEqual(order, [], '100 bytes at 1000 B/s takes 100 ms');
  await advance(t, 1);
  assert.deepEqual(order, [1]);
  await advance(t, 100);
  assert.deepEqual(order, [1, 2]);
  await advance(t, 100);
  await Promise.all(all);
  assert.deepEqual(order, [1, 2, 3], 'FIFO, one every 100 ms');
});

test('keeps strict FIFO order across a large batch of waiters', async (t) => {
  useFakeTime(t);
  const lim = new Limiter(1024 * 1024); // 1 MiB/s
  lim.tokens = 0;
  const order = [];
  const tasks = Array.from({ length: 80 }, (_, i) => lim.take(4096).then(() => order.push(i)));
  // 80 * 4 KiB = 320 KiB at 1 MiB/s: 312.5 ms.
  await advance(t, 300, 5);
  assert.ok(order.length < 80, 'not done before the bytes are due');
  await advance(t, 50, 5);
  await Promise.all(tasks);
  assert.deepEqual(
    order,
    Array.from({ length: 80 }, (_, i) => i)
  );
});

test('an aborted waiter wakes at once, without waiting for refill', async (t) => {
  useFakeTime(t);
  const lim = new Limiter(10); // 10 B/s: 500 bytes would take 50 s
  await lim.take(10);
  const ac = new AbortController();
  const waiter = track(lim.take(500, ac.signal));
  await settle();
  assert.equal(waiter.done, false);
  ac.abort();
  await settle();
  assert.equal(waiter.done, true, 'woke with no time passing');
});

test('setRate(0) releases every queued waiter at once', async (t) => {
  useFakeTime(t);
  const lim = new Limiter(10);
  await lim.take(10);
  const a = track(lim.take(500));
  const b = track(lim.take(500));
  await settle();
  assert.equal(a.done || b.done, false);
  lim.setRate(0);
  await settle();
  assert.equal(a.done && b.done, true, 'unlimited rate wakes everyone with no time passing');
});
