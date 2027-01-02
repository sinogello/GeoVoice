// A time of its own, for tests that would have to wait. It goes on by one step each time that everybody in this process has had a few turns to do what
// there was to do. So five minutes are over in a second, and a busy machine makes no difference.
// To import this is enough. What Node itself does with time is not touched, and another process knows nothing of it.
import { after } from 'node:test';

const STEP = 50; // milliseconds
const TURNS = 10; // of the event loop

let time = 0;
let isOver = false;
const timers = new Set();

class Timer {
  constructor(action, ms = 0, isRepeated = false) {
    Object.assign(this, { action, ms, isRepeated });
    this.refresh();
  }

  refresh() {
    this.at = time + this.ms;
    timers.add(this);
    return this;
  }

  unref() {
    return this;
  }
}

globalThis.setTimeout = (action, ms) => new Timer(action, ms);
globalThis.setInterval = (action, ms) => new Timer(action, ms, true);
globalThis.clearTimeout = globalThis.clearInterval = timer => timers.delete(timer);
performance.now = () => time;

async function run() {
  while (!isOver) {
    for (let i = 0; i < TURNS; i++) await new Promise(setImmediate);
    time += STEP;
    for (const timer of [...timers].filter(({ at }) => at <= time).sort((a, b) => a.at - b.at)) {
      if (!timers.delete(timer)) continue; // another one has stopped it
      if (timer.isRepeated) timer.refresh();
      timer.action();
    }
  }
}

run();
after(() => { isOver = true; });
