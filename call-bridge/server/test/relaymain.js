// What the relay has around it, for its tests: the main program at its control.sock, and the relay itself, in this process or in one of its own.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../share/config.js';
import { createRelay } from '../share/server.js';
import { runNode } from './helpers.js';
import { clientHash, FakeClient } from './relayclient.js';
import { FakePhone } from './relayphone.js';

export const PHONE = 'fake-phone-1';
export const newKey = () => randomBytes(32).toString('base64url');
export const keyHash = key => createHash('sha256').update(key).digest('hex');
const sum = clients => clients.reduce((all, { down, up, twice }) => all + down + up + twice, 0);

// As in helpers.js, but by the time of relayclock.js where that is used.
export const sleep = ms => new Promise(go => setTimeout(go, ms));
export async function until(probe, what) {
  for (const end = performance.now() + 5000; performance.now() < end; await sleep(5)) {
    const value = await probe();
    if (value) return value;
  }
  throw new Error(`waited in vain for ${what}`);
}

// For what has to happen at once. In the time of relayclock.js somebody else could do it later, and nobody would notice.
export async function soon(promise) {
  const start = performance.now(), value = await promise, took = performance.now() - start;
  if (took > 500) throw new Error(`it took ${took} ms`);
  return value;
}

// Right in the folder for temporary files: on a Mac the path of a Unix socket has 104 bytes at most.
export function shortDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export class FakeMain {
  inbox = [];
  phones = null; // the list; as long as there is none, it says nothing
  calls = false;

  // `isHonest` false: it says only what the test lets it say, not that it has stored something.
  constructor(file, { isHonest = true } = {}) {
    Object.assign(this, { file, isHonest });
  }

  async connect() {
    this.socket = connect(this.file).setEncoding('utf8');
    let rest = '';
    this.socket.on('data', text => {
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      lines.forEach(line => this.#take(JSON.parse(line)));
    });
    this.closed = new Promise(resolve => this.socket.on('close', resolve));
    await new Promise((resolve, reject) => this.socket.on('connect', resolve).on('error', reject));
    this.list();
    return this;
  }

  #take(message) {
    this.inbox.push(message);
    if (message.type === 'usage' && this.isHonest) this.store(message);
  }

  // Each number once, and the list follows from what is stored.
  store({ phone, seq, clients }) {
    const entry = this.phones.find(({ id }) => id === phone);
    if (entry && seq > entry.seq) Object.assign(entry, { seq, left: entry.left - sum(clients) });
    this.send('stored', { phone, seq });
    this.list();
  }

  send(type, body) {
    this.socket.write(`${JSON.stringify({ type, ...body })}\n`);
  }

  list(change) {
    Object.assign(this, change);
    if (this.phones) this.send('list', { calls: this.calls, phones: this.phones });
  }

  // Changes what the list says about one phone.
  set(change, id = PHONE) {
    Object.assign(this.phones.find(phone => phone.id === id), change);
    this.list();
  }

  // Takes the oldest message of this type; others stay in the inbox.
  next(type) {
    return until(() => {
      const at = this.inbox.findIndex(m => m.type === type);
      return at < 0 ? null : this.inbox.splice(at, 1)[0];
    }, type);
  }

  all(type) {
    return this.inbox.filter(m => m.type === type);
  }

  // Resolves when the relay has said that for these phones somebody waits, each as { id, over }.
  wanted(...phones) {
    const text = JSON.stringify(phones);
    return until(() => JSON.stringify(this.all('wanted').at(-1)?.phones) === text, `wanted ${text}`);
  }

  close() {
    this.socket.destroy();
  }
}

// A phone in the list, with one client.
export const listed = more => ({
  id: PHONE, key: null, open: 0, state: 'idle', online: true, left: 1e9, seq: 0, clients: [{ id: 1, hash: clientHash('secret') }], ...more,
});

// Starts `node share/relay.js`.
export async function runRelay(t, { timers = {}, limits = {}, dir = shortDir(t) } = {}) {
  const env = { RUNTIME_DIRECTORY: dir, TIMERS: JSON.stringify(timers), LIMITS: JSON.stringify(limits) };
  const run = runNode(t, 'share/relay.js', { env });
  await until(() => {
    if (run.child.exitCode !== null) throw new Error(`the relay did not start: ${run.err}`);
    return run.out.includes('已启动');
  }, 'the relay to start');
  return Object.assign(run, { dir, at: { path: path.join(dir, 'http.sock') }, control: path.join(dir, 'control.sock') });
}

// The same in this process, where its counts can be seen.
export async function startRelay(t, { timers = {}, limits = {}, dir = shortDir(t) } = {}) {
  const config = loadConfig({ RUNTIME_DIRECTORY: dir, TIMERS: JSON.stringify(timers), LIMITS: JSON.stringify(limits) });
  const relay = createRelay(config);
  await relay.start();
  t.after(() => relay.stop());
  return Object.assign(relay, { dir, at: { path: config.http }, control: config.control });
}

// Resolves when nobody is served any more and nothing has stayed behind: whoever is still connected is a phone, with so many lines.
export const allClosed = (relay, lines = 0) => until(async () => {
  const open = await new Promise(resolve => relay.server.getConnections((error, count) => resolve(count)));
  const { strangers, sites, requests, lines: known } = relay.counts();
  return !strangers && !sites && !requests && known === lines && open === lines;
}, 'everything to be closed');

// A relay, the main program with one phone in its list, and that phone, which has not been woken yet. `start` is one of the two above.
export async function startBare(t, { start = startRelay, phone: behaviour, entry, isHonest, ...options } = {}) {
  const relay = await start(t, options);
  const main = new FakeMain(relay.control, { isHonest });
  const key = newKey(), open = Date.now();
  main.phones = [listed({ key: keyHash(key), open, state: 'ready', ...entry })];
  await main.connect();
  await main.wanted();
  const phone = new FakePhone(relay.at, behaviour);
  t.after(() => phone.stop());
  t.after(() => main.close());
  return { relay, main, phone, key, open, go: client => new FakeClient(relay.at, client) };
}

// The same with its connections open.
export async function startAll(t, options) {
  const all = await startBare(t, options);
  all.phone.wake(all.open, all.key);
  await until(() => all.phone.free.length === 8, 'the free connections');
  return all;
}

// One connection of the phone, by hand.
export class Line {
  data = Buffer.alloc(0);
  isOver = false; // the relay has ended it

  constructor({ socket, head }) {
    this.socket = socket;
    this.data = head;
    socket.on('data', bytes => {
      this.data = Buffer.concat([this.data, bytes]);
    });
    for (const end of ['end', 'close']) socket.on(end, () => { this.isOver = true; });
  }

  async take(bytes) {
    await until(() => this.data.length >= bytes, `${bytes} bytes`);
    const taken = this.data.subarray(0, bytes);
    this.data = this.data.subarray(bytes);
    return taken;
  }

  async order() {
    return JSON.parse(await this.take((await this.take(2)).readUInt16BE()));
  }

  say(...bytes) {
    this.socket.write(Buffer.concat(bytes.map(part => (typeof part === 'number' ? Buffer.from([part]) : Buffer.from(part)))));
  }

  over() {
    return until(() => this.isOver, 'the relay to close it');
  }
}
