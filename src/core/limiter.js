'use strict';

// Token-bucket rate limiter. rate is bytes/second; 0 means unlimited.
// Several limiters can be chained (global + per-download) by awaiting each.
class Limiter {
  constructor(rate = 0) {
    this.rate = rate;
    this.tokens = rate;
    this.last = Date.now();
  }

  setRate(rate) {
    this.rate = Math.max(0, Number(rate) || 0);
    this.tokens = Math.min(this.tokens, this.rate);
  }

  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
  }

  async take(bytes) {
    while (this.rate > 0) {
      this.refill();
      if (this.tokens >= Math.min(bytes, this.rate)) {
        this.tokens -= bytes;
        return;
      }
      const wait = ((Math.min(bytes, this.rate) - this.tokens) / this.rate) * 1000;
      await new Promise((r) => setTimeout(r, Math.max(10, Math.min(wait, 1000))));
    }
  }
}

module.exports = { Limiter };
