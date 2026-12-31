// Sliding windows over one list of hits. A rule is { max, ms, perKey }. The list only stays short if nothing is added while there is a wait.
export class Limiter {
  #hits = [];

  constructor(...rules) {
    this.rules = rules;
    this.longest = Math.max(...rules.map(rule => rule.ms));
  }

  // Milliseconds until `key` may go again, 0 when it may go now.
  wait(key, now = performance.now()) {
    this.#hits = this.#hits.filter(hit => hit.at > now - this.longest);
    const waits = this.rules.map(({ max, ms, perKey }) => {
      const hits = this.#hits.filter(hit => hit.at > now - ms && (!perKey || hit.key === key));
      return hits.length < max ? 0 : hits.at(-max).at + ms - now;
    });
    return Math.max(...waits);
  }

  add(key, now = performance.now()) {
    const hit = { key, at: now };
    this.#hits.push(hit);
    return hit;
  }

  forget(hit) {
    this.#hits = this.#hits.filter(other => other !== hit);
  }
}

// The server has one thread for everybody, and this is how much of it one user gets: `max` ms of work in `ms`. What has been used runs off evenly.
export class Share {
  #used = 0;
  #at = performance.now();

  constructor(max, ms) {
    this.max = max;
    this.ms = ms;
  }

  isUsedUp() {
    const now = performance.now();
    this.#used = Math.max(0, this.#used - (now - this.#at) * this.max / this.ms);
    this.#at = now;
    return this.#used > this.max;
  }

  use(action) {
    const start = performance.now();
    try {
      return action();
    } finally {
      this.#used += performance.now() - start;
    }
  }
}
