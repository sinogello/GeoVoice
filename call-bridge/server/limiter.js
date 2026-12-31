// Sliding windows over one list of hits. A rule is { max, ms, perKey }.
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
