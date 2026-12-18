'use strict';

// Token-bucket rate limiter with a single shared refill timer, monotonic clock
// protection against backward NTP jumps, and optional per-owner deficit
// round-robin fairness so multi-connection downloads do not starve single-stream ones.
// rate is bytes/second; 0 means unlimited.
class Limiter {
  constructor(rate = 0) {
    this.rate = Math.max(0, Number(rate) || 0);
    this.tokens = this.rate;
    this.last = Date.now();
    this._queue = [];
    this._head = 0;
    this._ownerQueues = new Map(); // owner -> { items: [], head: 0 }
    this._ownerOrder = []; // active owners in round-robin rotation
    this._timer = null;
  }

  _pendingCount() {
    let count = this._queue.length - this._head;
    for (const q of this._ownerQueues.values()) count += q.items.length - q.head;
    return count;
  }

  _shiftFifo() {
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

  _peekNext() {
    while (this._head < this._queue.length && !this._queue[this._head]) this._head++;
    if (this._head < this._queue.length) return { kind: 'fifo', entry: this._queue[this._head] };
    while (this._ownerOrder.length) {
      const owner = this._ownerOrder[0];
      const q = this._ownerQueues.get(owner);
      if (!q) {
        this._ownerOrder.shift();
        continue;
      }
      while (q.head < q.items.length && !q.items[q.head]) q.head++;
      if (q.head >= q.items.length) {
        this._ownerQueues.delete(owner);
        this._ownerOrder.shift();
        continue;
      }
      return { kind: 'owner', owner, entry: q.items[q.head] };
    }
    return null;
  }

  _shiftNext() {
    const next = this._peekNext();
    if (!next) return null;
    if (next.kind === 'fifo') return this._shiftFifo();
    const q = this._ownerQueues.get(next.owner);
    const item = q.items[q.head];
    q.items[q.head++] = null;
    if (q.head >= 64 && q.head * 2 >= q.items.length) {
      q.items = q.items.slice(q.head);
      q.head = 0;
    } else if (q.head >= q.items.length) {
      q.items.length = 0;
      q.head = 0;
    }
    // Rotate owner to the back of the round-robin ring so other downloads get fair turns.
    this._ownerOrder.shift();
    if (q.head < q.items.length) this._ownerOrder.push(next.owner);
    else this._ownerQueues.delete(next.owner);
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
    // Clamp negative elapsed time so a backward NTP clock jump never subtracts tokens or stalls.
    const dt = Math.max(0, now - this.last);
    if (this.rate > 0 && dt > 0) {
      this.tokens = Math.min(this.rate, this.tokens + (dt / 1000) * this.rate);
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
      let item;
      while ((item = this._shiftNext())) item.done();
      return;
    }
    this.refill();
    let next;
    while ((next = this._peekNext())) {
      const head = next.entry;
      const need = Math.min(head.bytes, this.rate);
      if (this.tokens < need) {
        const wait = ((need - this.tokens) / this.rate) * 1000;
        this._timer = setTimeout(() => {
          this._timer = null;
          this._drain();
        }, Math.max(4, Math.min(wait, 1000)));
        if (this._timer.unref) this._timer.unref();
        return;
      }
      this._shiftNext();
      this.tokens -= head.bytes;
      head.done();
    }
  }

  take(bytes, signal, owner = null) {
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
        if (owner != null) {
          const q = this._ownerQueues.get(owner);
          if (q) {
            const i = q.items.indexOf(entry, q.head);
            if (i >= 0) q.items[i] = null;
            while (q.head < q.items.length && !q.items[q.head]) q.head++;
            if (q.head >= q.items.length) {
              this._ownerQueues.delete(owner);
              const oi = this._ownerOrder.indexOf(owner);
              if (oi >= 0) this._ownerOrder.splice(oi, 1);
            }
          }
        } else {
          const i = this._queue.indexOf(entry, this._head);
          if (i >= 0) this._queue[i] = null;
          while (this._head < this._queue.length && !this._queue[this._head]) this._head++;
          if (this._head >= this._queue.length) {
            this._queue.length = 0;
            this._head = 0;
          }
        }
        if (this._pendingCount() === 0) this._clearTimer();
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (owner != null) {
        let q = this._ownerQueues.get(owner);
        if (!q) {
          q = { items: [], head: 0 };
          this._ownerQueues.set(owner, q);
          this._ownerOrder.push(owner);
        }
        q.items.push(entry);
      } else {
        this._queue.push(entry);
      }
      if (!this._timer) this._drain();
    });
  }
}

module.exports = { Limiter };
