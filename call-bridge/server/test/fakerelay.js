// The relay as the contract describes it, seen from the main program. It decides nothing by itself: a test says what it says.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openApp } from './app.js';
import { startServer, until } from './helpers.js';

// What an app says of sharing as long as nothing has happened.
export const SHARE = { on: true, roaming: false, state: 'idle', why: null, opened: 0, told: 0, address: '', sim: null, udp: true };

export class Relay {
  lists = []; // all that have come, and the others
  inbox = [];
  waiting = []; // the phones in its last `wanted`
  connections = 0;
  heard = () => {}; // for a test that does something with each list

  // On a Mac the path of a Unix socket has 104 bytes at most, so this one is as short as it can be.
  constructor(t) {
    this.dir = mkdtempSync(path.join(tmpdir(), 'cb-'));
    this.env = { SHARE_SOCKET: path.join(this.dir, 's') };
    t.after(() => {
      this.stop();
      rmSync(this.dir, { recursive: true });
    });
  }

  static async start(t) {
    const relay = new Relay(t);
    await relay.listen();
    return relay;
  }

  listen() {
    this.server = createServer(socket => {
      let rest = '';
      this.socket = socket;
      this.connections++;
      this.first = null;
      this.send('wanted', { phones: this.waiting });
      socket.on('error', () => {}).setEncoding('utf8').on('data', text => {
        const lines = (rest + text).split('\n');
        rest = lines.pop();
        for (const m of lines.map(line => JSON.parse(line))) {
          this.first ??= m.type;
          if (m.type !== 'list') this.inbox.push(m);
          else if (this.lists.push(m)) this.heard(m);
        }
      });
    });
    return once(this.server.listen(this.env.SHARE_SOCKET), 'listening');
  }

  // As if it had ended. The path goes with it.
  stop() {
    this.server?.close();
    this.socket?.destroy();
  }

  raw(text) {
    this.socket.write(text);
  }

  send(type, body) {
    this.raw(`${JSON.stringify({ type, ...body })}\n`);
  }

  // For which phones somebody waits from now on: [id, over].
  wanted(...phones) {
    this.waiting = phones.map(([id, over]) => ({ id, over }));
    this.send('wanted', { phones: this.waiting });
  }

  // Resolves once the main program has handled everything that the relay has said.
  async settled() {
    this.send('usage', { phone: 'nobody', seq: 0, clients: [] });
    await this.next('stored');
  }

  // The last list, as soon as it is as wanted.
  list(right = () => true, what = 'the list') {
    return until(() => this.lists.length && right(this.lists.at(-1)) && this.lists.at(-1), what);
  }

  // What the last list says of this phone, as soon as it is as wanted.
  async phone(id, right = () => true) {
    const find = ({ phones }) => phones.find(phone => phone.id === id);
    return find(await this.list(list => find(list) && right(find(list)), 'the phone in the list'));
  }

  next(type) {
    return until(() => {
      const at = this.inbox.findIndex(m => m.type === type);
      return at < 0 ? null : this.inbox.splice(at, 1)[0];
    }, type);
  }
}

// A server with a relay, a page, and a phone that shares. What the app says of that is `share`, to be changed by the test.
export async function openShared(t, { timers, env } = {}) {
  const relay = await Relay.start(t);
  const server = await startServer(t, { shareNews: 10, ...timers }, { ...relay.env, ...env });
  const { page, app } = await openApp(server, { share: { ...SHARE } });
  const { id } = app.device;
  await relay.phone(id);
  return { relay, server, page, app, id, share: app.phone.share };
}

export async function addClient(page, device, name = 'Mac') {
  page.send('share.add', { device, name });
  return page.next('share.added');
}

// What the page shows of sharing for this phone, as soon as it is as wanted.
export function shown(page, id, right) {
  return until(() => {
    const share = page.got('devices').at(-1)?.devices.find(device => device.id === id)?.share;
    return share && right(share) && share;
  }, 'the phone on the page');
}
