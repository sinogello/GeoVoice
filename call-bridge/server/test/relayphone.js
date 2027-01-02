// A phone that shares its mobile data, as the app does it: it keeps connections to the relay and goes to the sites, which are made up.
// `at` is where: { path } is the Unix socket of the relay itself, { host, port, tls } is Caddy in front of it; `tls` is true, or the options for it.
// What goes over /device/sync is up to whoever uses it: `wake` is what the phone is told, and `tell` is called with what it says.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

// What a site does with its end of the connection.
export const echo = socket => socket.pipe(socket);
export const give = (bytes, size = 64 * 1024) => socket => {
  Readable.from((function* () {
    for (let left = bytes; left > 0; left -= size) yield Buffer.alloc(Math.min(left, size), left % 251);
  })()).pipe(socket);
};
export const swallow = () => {}; // does not read: what is sent to it stands still

export class FakePhone {
  state = 'idle';
  why = null;
  opened = 0; // the last number it has acted on
  count = 0; // how often its way to the server has changed since then
  lines = new Set(); // its connections, each { socket, order }; it is free as long as it has no order
  lost = []; // those that are dead without that anybody has closed them
  orders = []; // all that have come
  refused = []; // the HTTP status each time it was not let in
  #key = null;
  #way = {}; // another object whenever the way to the server is another one
  #opening = 0;
  #tries = 0;
  #again = null;
  #idle = null;
  #timers = new Set();
  #waiting = []; // sites that wait for the mobile network

  constructor(at, options) {
    this.at = at;
    Object.assign(this, {
      via: 'wifi',
      address: '198.51.100.7', // from where it comes; behind Caddy that is not up to the phone
      scale: 1, // of all the times here, so that tests can be quick
      connect: 0, // ms until it is connected to the relay,
      start: 0, // until it has its mobile network, Infinity if there is none,
      fail: null, // or why it fails as soon as it has been woken;
      confirm: 0, // until it has read where to go, Infinity if it never says so,
      reach: 0, // until the site is reached,
      result: 0, // or not. Also a function of the order.
      site: echo, // called with the connection and the order
      tell: () => {},
    }, options);
  }

  get free() {
    return [...this.lines].filter(line => !line.order);
  }

  after(ms, action) {
    if (ms === Infinity) return null;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      action();
    }, ms * this.scale);
    this.#timers.add(timer);
    return timer;
  }

  say(state, why = null) {
    Object.assign(this, { state, why });
    if (state === 'failed' || state === 'idle') this.free.forEach(line => this.#close(line));
    this.#waiting.splice(0).forEach(go => go());
    this.tell({ state, why, opened: this.opened });
  }

  // `open` and `key` from the answer of the server.
  wake(open, key) {
    if (open <= this.opened) return;
    Object.assign(this, { opened: open, count: 0 });
    this.#key = key;
    this.#tries = 0;
    this.free.forEach(line => this.#close(line));
    this.say('starting');
    const unlessOver = action => () => this.opened === open && this.state === 'starting' && action();
    if (this.fail) this.after(300, unlessOver(() => this.say('failed', this.fail)));
    else this.after(this.start, unlessOver(() => this.say('ready')));
    this.after(10_000, unlessOver(() => this.say('failed', 'no_signal')));
    this.#stayAwake();
    this.fill();
  }

  // Opens what is missing: 8 free connections, and `more`.
  fill(more = 0) {
    clearTimeout(this.#again);
    this.#again = null;
    if (!['starting', 'ready'].includes(this.state)) return;
    const missing = Math.min(32, 8 + more) - this.free.length - this.#opening;
    for (let i = 0; i < missing; i++) this.#open();
  }

  // From now on nothing comes from its connections any more, and nobody reads what is sent to them. The phone does not know it.
  die() {
    this.#way = {};
    this.#opening = 0;
    this.lines.forEach(({ socket }) => this.#lose(socket));
    this.lines.clear();
  }

  // Another network: what was open is dead, and after `gap` the phone comes back on another way.
  leave(gap, via = this.via) {
    this.die();
    clearTimeout(this.#again);
    this.after(gap, () => {
      Object.assign(this, { count: this.count + 1, via });
      this.#tries = 0;
      this.fill();
    });
  }

  stop() {
    this.state = 'idle';
    this.#timers.forEach(clearTimeout);
    for (const socket of [...[...this.lines].map(line => line.socket), ...this.lost]) socket.destroy();
  }

  // Resolves to the address from which the relay sees it come, or to the HTTP status.
  whoami(key = this.#key) {
    return new Promise((resolve, reject) => {
      this.request('/share/whoami', { Authorization: `Bearer ${key}` })
        .on('response', async res => resolve(res.statusCode === 200 ? Buffer.concat(await res.toArray()).toString() : res.statusCode))
        .on('error', reject)
        .end();
    });
  }

  request(target, headers) {
    const { path, host, port, tls } = this.at;
    const where = path ? { socketPath: path } : { host, port, ...(tls === true ? {} : tls) };
    const caller = path && { 'X-Forwarded-For': `192.0.2.99, ${this.address}` }; // what Caddy says of somebody who has claimed to be another
    return (tls ? https : http).request({ ...where, path: target, agent: false, headers: { ...headers, ...caller } });
  }

  // One connection to the relay, also one that makes no sense. Resolves to { status, socket, head }; the status is 0 if nobody is there.
  knock({ key = this.#key, session = `${this.opened}.${this.count}`, via = this.via, upgrade = 'geovoice-share' } = {}) {
    return new Promise(resolve => {
      const headers = { Connection: 'Upgrade', Upgrade: upgrade, Authorization: `Bearer ${key}`, 'Share-Session': session, 'Share-Via': via };
      this.request('/share/phone', headers)
        .on('upgrade', (res, socket, head) => {
          socket.on('error', () => {});
          resolve({ status: res.statusCode, socket, head });
        })
        .on('response', res => {
          res.resume();
          resolve({ status: res.statusCode });
        })
        .on('error', () => resolve({ status: 0 }))
        .end();
    });
  }

  #close(line) {
    this.lines.delete(line);
    line.socket.destroy();
  }

  #lose(socket) {
    socket.unpipe();
    socket.removeAllListeners();
    socket.on('error', () => {}).pause();
    socket.write = socket.end = () => true;
    this.lost.push(socket);
  }

  // Until nothing has gone through for five minutes.
  #stayAwake() {
    const traffic = () => [...this.lines].reduce((all, { socket }) => all + socket.bytesRead + socket.bytesWritten, 0);
    const before = traffic();
    clearTimeout(this.#idle);
    this.#idle = this.after(300_000, () => {
      if (traffic() !== before) return this.#stayAwake();
      this.lines.forEach(line => this.#close(line));
      this.say('idle');
    });
  }

  #open() {
    const way = this.#way, session = `${this.opened}.${this.count}`;
    this.#opening++;
    this.after(this.connect, async () => {
      if (way !== this.#way) return;
      const { status, socket, head } = await this.knock({ session });
      if (way !== this.#way) return socket && this.#lose(socket);
      this.#opening--;
      const isOld = session !== `${this.opened}.${this.count}`;
      if (status !== 101) this.refused.push(status);
      if (status === 101 && !isOld && ['starting', 'ready'].includes(this.state)) {
        this.#tries = 0;
        return this.#hold(socket, head);
      }
      socket?.destroy();
      if (isOld) return this.fill();
      if (status === 401) return this.state !== 'idle' && this.say('idle'); // somebody has to wake it
      this.#again ??= this.after([1000, 2000, 5000, 10_000][Math.min(this.#tries++, 3)], () => this.fill()); // once for all that failed together
    });
  }

  // Waits until the relay says where to go.
  #hold(socket, head) {
    const line = { socket, order: null };
    this.lines.add(line);
    let data = Buffer.alloc(0);
    const listen = bytes => {
      data = Buffer.concat([data, bytes]);
      if (data.length < 2 || data.length < 2 + data.readUInt16BE()) return;
      const end = 2 + data.readUInt16BE();
      socket.off('data', listen);
      socket.pause();
      if (data.length > end) socket.unshift(data.subarray(end));
      line.order = JSON.parse(data.subarray(2, end));
      this.orders.push(line.order);
      this.#stayAwake();
      this.#go(line);
      this.fill(line.order.more);
    };
    socket.on('data', listen);
    socket.on('end', () => line.order || this.#close(line));
    socket.on('close', () => {
      this.lines.delete(line);
      if (!line.order) this.fill();
    });
    if (head.length) listen(head);
  }

  #go(line) {
    const { socket, order } = line;
    let isAnswered = false;
    const answer = result => {
      if (isAnswered || !this.lines.has(line)) return;
      isAnswered = true;
      socket.write(Buffer.from([result]));
      if (result === 0) this.site(socket, order);
      else this.#close(line);
    };
    const go = () => {
      if (this.state === 'starting') this.#waiting.push(go);
      else if (this.state !== 'ready') answer(1);
      else this.after(this.reach, () => answer(typeof this.result === 'function' ? this.result(order) : this.result));
    };
    this.after(this.confirm, () => {
      if (!this.lines.has(line)) return;
      socket.write(Buffer.from([1]));
      this.after(10_000, () => answer(5));
      go();
    });
  }
}
