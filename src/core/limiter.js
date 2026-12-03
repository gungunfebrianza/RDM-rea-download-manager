'use strict';

// Token-bucket rate limiter with a single shared refill timer and a FIFO waiter
// queue. rate is bytes/second; 0 means unlimited.
class Limiter {
  constructor(rate = 0) {
    this.rate = Math.max(0, Number(rate) || 0);
    this.tokens = this.rate;
    this.last = Date.now();
    this._queue = [];
    this._head = 0;
    this._timer = null;
  }

  _pendingCount() {
    return this._queue.length - this._head;
  }

  _shift() {
    if (this._head >= this._queue.length) return null;
    const item = this._queue[this._head];
    this._queue[this._head++] = null;
    if (this._head >= 64 && this._head * 2 >= this._queue.length) {
      this._queue = this._queue.slice(this._head);
      this._head = 0;
    } else if (this._head >= this._queue.length) {
      this._queue.length = 0;
      this._head = 0;
    }
    return item;
  }

  setRate(rate) {
    this.refill();
    this.rate = Math.max(0, Number(rate) || 0);
    this.tokens = Math.min(this.tokens, this.rate);
    this._drain();
  }

  refill() {
    const now = Date.now();
    if (this.rate > 0) {
      this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
    }
    this.last = now;
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _drain() {
    this._clearTimer();
    if (this.rate <= 0) {
      while (this._pendingCount() > 0) this._shift().done();
      return;
    }
    this.refill();
    while (this._pendingCount() > 0) {
      const head = this._queue[this._head];
      if (!head) {
        this._shift();
        continue;
      }
      const need = Math.min(head.bytes, this.rate);
      if (this.tokens < need) {
        const wait = ((need - this.tokens) / this.rate) * 1000;
        this._timer = setTimeout(() => {
          this._timer = null;
          this._drain();
        }, Math.max(10, Math.min(wait, 1000)));
        if (this._timer.unref) this._timer.unref();
        return;
      }
      this._shift();
      this.tokens -= head.bytes;
      head.done();
    }
  }

  take(bytes, signal) {
    if (this.rate <= 0 || signal?.aborted) return Promise.resolve();
    this.refill();
    if (this._pendingCount() === 0 && this.tokens >= Math.min(bytes, this.rate)) {
      this.tokens -= bytes;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const entry = {
        bytes,
        done: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const i = this._queue.indexOf(entry, this._head);
        if (i >= 0) this._queue[i] = null;
        while (this._head < this._queue.length && !this._queue[this._head]) this._head++;
        if (this._pendingCount() === 0) {
          this._queue.length = 0;
          this._head = 0;
          this._clearTimer();
        }
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this._queue.push(entry);
      if (!this._timer) this._drain();
    });
  }
}

module.exports = { Limiter };
