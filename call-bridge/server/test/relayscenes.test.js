// The rules for waking the phone, played through with the real relay and the real times: whatever clients, phone and network do, everybody is served or told
// soon, and the phone hears little of it. Its SMS go the same way, and it keeps quiet for a minute when it has got more than 20 answers in one.
import './relayclock.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FakeClient } from './relayclient.js';
import { allClosed, FakeMain, keyHash, listed, newKey, shortDir, startRelay } from './relaymain.js';
import { FakePhone } from './relayphone.js';

const seconds = () => performance.now() / 1000;

class Scene {
  served = []; // how many seconds each of them has waited,
  lost = []; // also those that have been closed without their site
  numbers = 0; // how often the main program has made one
  answers = []; // when it has answered the phone
  number = 0;
  #key = null;
  #made = -99; // when it has made the last one
  #told = { state: 'idle', opened: 0 }; // what the phone has said last
  #isHeld = true; // a request of the phone is at the server and waits for its answer
  #isSynced = true; // the way for those requests is open
  #isTest = false;
  #tested = null; // the number of the test that goes on

  // `hear`: how many seconds until the main program knows a new state.
  constructor(t, { hear = 0.15, ...phone } = {}) {
    Object.assign(this, { t, hear, options: phone });
  }

  async begin() {
    this.dir = shortDir(this.t);
    this.relay = await startRelay(this.t, { dir: this.dir });
    this.phone = new FakePhone(this.relay.at, {
      start: 1500,
      connect: 500,
      site: socket => {
        socket.write('here');
        this.at(1, () => socket.end());
      },
      tell: said => this.at(this.hear, () => this.#hear(said)),
      ...this.options,
    });
    await this.#startMain();
    const tick = setInterval(() => this.#decide(), 50);
    this.t.after(() => {
      clearInterval(tick);
      this.phone.stop();
      this.main.close();
    });
    return this;
  }

  at(after, action) {
    setTimeout(action, after * 1000);
  }

  wait(time) {
    return new Promise(go => this.at(time, go));
  }

  async #startMain() {
    this.main = new FakeMain(this.relay.control);
    this.main.phones = [this.#entry()];
    await this.main.connect();
  }

  #entry() {
    const { state, opened } = this.#told;
    const isOld = state !== 'unknown' && opened < this.number; // then it says something about an earlier number
    return listed({ open: this.number, key: this.#key && keyHash(this.#key), state: isOld ? 'starting' : state });
  }

  #list() {
    this.main.list({ phones: [this.#entry()] });
  }

  #hear(said) {
    if (!this.main || !this.#isSynced) return this.at(0.3, () => this.#hear(this.phone)); // it tries again, with what is true by then
    this.#told = { state: said.state, opened: said.opened };
    this.#list();
  }

  // When the main program makes a number, and when it answers the phone. PROTOCOL.md, "Waking the phone".
  #decide() {
    if (!this.main) return;
    const [waiting] = this.main.all('wanted').at(-1)?.phones ?? [];
    const isNeeded = (waiting && waiting.over !== null && this.number <= waiting.over) || (this.#isTest && !this.#tested);
    if (isNeeded && seconds() - this.#made >= 10) {
      this.number = Math.max(this.number + 1, Date.now());
      this.#key = newKey();
      this.#made = seconds();
      this.numbers++;
      if (this.#isTest) this.#tested ??= this.number;
      this.#list();
    }
    if (this.#tested && this.#told.opened >= this.#tested && ['ready', 'failed'].includes(this.#told.state)) this.#isTest = false;
    if (!(waiting || this.#isTest) || this.number <= this.#told.opened || !this.#isHeld || !this.#isSynced) return;
    this.#isHeld = false;
    const number = this.number, key = this.#key;
    this.at(0.05, () => {
      if (!this.#isSynced) return this.at(0.3, () => { this.#isHeld = true; });
      this.answers.push(seconds());
      this.phone.wake(number, key);
      this.at(Math.max(0.25, this.hear), () => {
        this.#isHeld = true;
        this.#hear(this.phone);
      });
    });
  }

  // 「测试」 on the page.
  press() {
    this.#isTest = true;
    this.#tested = null;
  }

  come() {
    const start = seconds();
    const client = new FakeClient(this.relay.at, { data: 'hello' });
    client.ws.once('message', () => this.served.push(seconds() - start));
    client.closed.then(() => client.received || this.lost.push(seconds() - start));
  }

  // So many clients within so many seconds.
  burst(clients, within, from = 0) {
    for (let i = 0; i < clients; i++) this.at(from + i * within / clients, () => this.come());
  }

  // Until the phone is ready. What has been before does not count.
  async ready() {
    this.come();
    await this.wait(15);
    Object.assign(this, { served: [], lost: [], numbers: 0, answers: [] });
  }

  // What is open dies without a word, and after so many seconds the phone is back on another way.
  leave(gap) {
    this.#isSynced = false;
    this.phone.leave(gap * 1000);
    this.at(gap + 0.9, () => { this.#isSynced = true; });
  }

  async restartRelay(down) {
    this.main.close();
    await this.relay.stop();
    await this.wait(down);
    this.relay = await startRelay(this.t, { dir: this.dir });
    await this.wait(0.3);
    await this.#startMain();
  }

  async restartMain(down, isKept) {
    this.main.close();
    this.main = null;
    await this.wait(down);
    this.#told = { state: 'unknown', opened: -1 };
    if (!isKept) [this.number, this.#key] = [0, null];
    await this.#startMain();
    await this.wait(1.5);
    this.#hear(this.phone);
  }

  async check({ served = 0, slowest = 0, lost = 0, numbers: [least, most] }) {
    const slow = Math.max(0, ...this.served);
    const answers = Math.max(0, ...this.answers.map(from => this.answers.filter(at => at >= from && at < from + 60).length));
    const all = `served ${this.served.length}, the slowest in ${slow.toFixed(1)} s, lost ${this.lost.length}, ${this.numbers} numbers, ${answers} answers in a minute`;
    if (process.env.SHOW) console.error(`${this.t.name}: ${all}`);
    assert.deepEqual([this.served.length, this.lost.length], [served, lost], all);
    assert.ok(slow <= slowest, all);
    assert.ok(this.numbers >= least && this.numbers <= most, all);
    assert.ok(answers <= 6, all);
    await allClosed(this.relay, this.relay.counts().lines);
  }
}

const scene = (name, options, play) => test(name, async t => play(await new Scene(t, options).begin()));
const pages = (s, count, clients, within, every) => {
  for (let i = 0; i < count; i++) s.burst(clients, within, i * every);
};

describe('scenes', { concurrency: true }, () => {
  scene('idle, and one client comes', {}, async s => {
    s.come();
    await s.wait(20);
    await s.check({ served: 1, slowest: 3, numbers: [1, 1] });
  });

  scene('idle, and the mobile network takes 6 s', { start: 6000 }, async s => {
    s.come();
    await s.wait(20);
    await s.check({ served: 1, slowest: 7, numbers: [1, 1] });
  });

  scene('idle, and a page opens 40 connections at once', {}, async s => {
    s.burst(40, 0.5);
    await s.wait(20);
    await s.check({ served: 40, slowest: 4, numbers: [1, 1] });
  });

  for (const connect of [0.1, 0.3, 0.5, 1]) {
    scene(`ready, and ten pages of 40 in a minute, with ${connect} s to connect`, { connect: connect * 1000 }, async s => {
      await s.ready();
      pages(s, 10, 40, 0.5, 6);
      await s.wait(80);
      await s.check({ served: 400, slowest: 3 * connect + 1, numbers: [0, 0] });
    });
  }

  scene('ready, and twenty pages of 80 in a minute', {}, async s => {
    await s.ready();
    pages(s, 20, 80, 1, 3);
    await s.wait(80);
    await s.check({ served: 1600, slowest: 3, numbers: [0, 0] });
  });

  scene('the 8 free connections are dead, and the phone does not know it', {}, async s => {
    await s.ready();
    s.phone.die();
    s.come();
    await s.wait(20);
    await s.check({ served: 1, slowest: 7, numbers: [1, 1] });
  });

  for (const [gap, slowest, numbers] of [[0.7, 2, 0], [3.2, 6, 1], [8, 11, 1]]) {
    scene(`the network is gone, and the phone is back after ${gap} s`, {}, async s => {
      await s.ready();
      s.leave(gap);
      s.at(0.1, () => s.come());
      s.at(gap + 1, () => s.come());
      await s.wait(40);
      await s.check({ served: 2, slowest, numbers: [0, numbers] });
    });
  }

  scene('the network changes twice', {}, async s => {
    await s.ready();
    s.leave(0.7);
    s.at(0.2, () => s.come());
    s.at(2, () => s.leave(0.7));
    s.at(2.1, () => s.come());
    s.at(5, () => s.come());
    await s.wait(40); // what was open on the way that is dead stays for 30 s
    await s.check({ served: 3, slowest: 2, numbers: [0, 0] });
  });

  scene('the relay restarts', {}, async s => {
    await s.ready();
    await s.restartRelay(1);
    s.come();
    s.at(2, () => s.come());
    await s.wait(30);
    await s.check({ served: 2, slowest: 3, numbers: [0, 0] });
  });

  for (const [isKept, most] of [[true, 0], [false, 1]]) {
    scene(`the main program restarts, one client a second, and the number is ${isKept ? 'kept' : 'lost'}`, {}, async s => {
      await s.ready();
      const isBack = s.restartMain(2, isKept);
      s.burst(40, 40);
      await isBack;
      await s.wait(60);
      await s.check({ served: 40, slowest: 3, numbers: [0, most] });
    });
  }

  for (const [name, options, numbers] of [
    ['mobile data is off', { fail: 'no_mobile' }, 10],
    ['there is no signal', { start: Infinity }, 8],
    [':share hangs', { connect: Infinity, start: Infinity }, 8],
    [':share crashes each time', { fail: 'crashed', connect: Infinity }, 10],
  ]) {
    scene(`${name}, and a client tries every second for five minutes`, options, async s => {
      s.burst(300, 300);
      await s.wait(320);
      await s.check({ lost: 300, numbers: [numbers - 1, numbers] });
      assert.ok(Math.max(...s.lost) < 11, 'nobody waits for longer than 10 s');
    });
  }

  scene('「测试」 is pressed once', {}, async s => {
    s.press();
    await s.wait(3);
    assert.equal(s.phone.state, 'ready');
    await s.wait(12);
    await s.check({ numbers: [1, 1] });
  });

  for (const hear of [0.15, 1.5]) {
    scene(`「测试」 is pressed every two seconds for a minute, and the phone answers in ${hear} s`, { hear }, async s => {
      for (let i = 0; i < 30; i++) s.at(i * 2, () => s.press());
      await s.wait(80);
      await s.check({ numbers: [6, 7] });
      assert.equal(s.phone.state, 'ready');
    });
  }

  scene('idle, ten pages in a minute, and the phone answers in 1.5 s', { hear: 1.5 }, async s => {
    pages(s, 10, 40, 0.5, 6);
    await s.wait(80);
    await s.check({ served: 400, slowest: 5, numbers: [1, 1] });
  });

  scene('mobile data is off, five clients a second, and the phone answers in 1.5 s', { fail: 'no_mobile', hear: 1.5 }, async s => {
    s.burst(1500, 300);
    await s.wait(320);
    await s.check({ lost: 1500, numbers: [9, 10] });
  });

  scene('a page every two seconds, and another network every 15 s', {}, async s => {
    pages(s, 60, 20, 0.5, 2);
    for (let i = 0; i < 8; i++) s.at(i * 15 + 7, () => s.leave(1.5));
    await s.wait(150);
    await s.check({ served: 1200, slowest: 5, numbers: [1, 2] });
  });
});
