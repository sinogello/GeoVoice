// While somebody is in a call, all that goes through the relay shares a small part of the line. Whoever has something to pass on waits for its turn.
const SLICE = 4096; // so much at a time, so that a page does not wait for ten downloads
const LATE = 50; // milliseconds that are made up for: timers are never on time

export class Pace {
  isOn = false;
  #turns = [];
  #next = 0; // when the next one may go
  #timer = null;

  constructor(bytesPerSecond) {
    this.rate = bytesPerSecond / 1000;
  }

  // How much to take a turn for.
  get slice() {
    return this.isOn ? SLICE : Infinity;
  }

  // Resolves when so many bytes may go.
  turn(bytes) {
    if (!this.isOn) return null;
    return new Promise(go => {
      this.#turns.push({ bytes, go });
      this.#go();
    });
  }

  #go() {
    clearTimeout(this.#timer);
    while (this.#turns.length) {
      const now = performance.now();
      if (this.isOn && this.#next > now) {
        this.#timer = setTimeout(() => this.#go(), this.#next - now).unref();
        return;
      }
      const { bytes, go } = this.#turns.shift();
      this.#next = Math.max(this.#next, now - LATE) + bytes / this.rate;
      go();
    }
  }
}
