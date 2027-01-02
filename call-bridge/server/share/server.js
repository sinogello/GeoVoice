// The relay as a whole: two Unix sockets, one where Caddy brings the phones and their clients, and one for the main program, which says who they are.
// See "Sharing mobile data" in PROTOCOL.md.
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { sha256 } from '../auth.js';
import { logError, refuse, reply, TEXT } from '../http.js';
import { createControl } from './control.js';
import { endOf } from './end.js';
import { Pace } from './pace.js';
import { createPhone } from './phone.js';
import { createStrangers } from './strangers.js';

const PROTOCOL = 'geovoice-share';
const SWITCHED = `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${PROTOCOL}\r\n\r\n`;
const hash = text => sha256(text).toString('hex');

export function createRelay(config) {
  const { timers, limits } = config;
  const pace = new Pace(limits.pace);
  const phones = new Map(); // by id, also those that are not in the list any more: what has gone through them still has to be stored
  let keys = null; // the phones in the list by the hash of their key, null as long as there has been no list
  let clients = new Map(); // { phone, id } by the hash of the client's secret
  let told = null; // who waits, as the main program knows it
  let onStored = () => {};

  function tellWanted() {
    const wanted = [...phones].map(([id, phone]) => ({ id, ...phone.carrier.wanted() })).filter(({ over }) => over !== undefined);
    const text = JSON.stringify(wanted);
    if (text === told) return;
    told = text;
    control.send('wanted', { phones: wanted });
  }

  function report(phone) {
    const usage = phone.usage.report();
    if (usage) control.send('usage', usage);
  }

  const control = createControl({
    joined() {
      told = null;
      tellWanted();
      phones.forEach(phone => phone.greet());
    },
    handle(message) {
      const phone = phones.get(message.phone);
      if (message.type === 'list') takeList(message);
      if (message.type === 'stored' && phone) {
        phone.usage.store(message.seq);
        onStored(phone);
      }
    },
  });

  function takeList({ calls, phones: listed }) {
    const byKey = new Map(), bySecret = new Map(), gone = new Set(phones.values());
    for (const entry of listed) {
      if (!phones.has(entry.id)) phones.set(entry.id, createPhone(entry.id, config, { pace, tell: control.send, changed: tellWanted }));
      const phone = phones.get(entry.id);
      gone.delete(phone);
      phone.update(entry);
      if (entry.key) byKey.set(entry.key, phone);
      for (const client of entry.clients) bySecret.set(client.hash, { phone, id: client.id });
    }
    keys = byKey; // only now: if this list makes no sense the last one stays
    clients = bySecret;
    pace.isOn = calls;
    gone.forEach(phone => phone.close());
  }

  // The phone whose key this is, or the HTTP status that refuses it.
  function phoneOf({ headers }) {
    if (!keys) return 503;
    const [, key] = /^Bearer +([\w-]{43})$/i.exec(headers.authorization) ?? [];
    const phone = key && keys.get(hash(key));
    phone?.carrier.hear();
    return phone || 401;
  }

  // Caddy appends the caller's address.
  const addressOf = ({ headers }) => headers['x-forwarded-for']?.split(',').at(-1).trim() ?? '';

  // These two return the HTTP status that refuses the connection, or nothing.
  function enterPhone(req, socket, head) {
    const phone = phoneOf(req);
    if (typeof phone === 'number') return phone;
    const [, number, count] = /^(\d{1,15})\.(\d{1,9})$/.exec(req.headers['share-session']) ?? [];
    const via = req.headers['share-via'];
    if (req.headers.upgrade.toLowerCase() !== PROTOCOL || !number || !['wifi', 'mobile'].includes(via)) return 400;
    if (head.length) return 400; // it has not been asked anything yet
    const address = addressOf(req);
    const status = phone.carrier.admit(Number(number), Number(count), `${via} ${address}`);
    if (status) return status;
    socket.write(SWITCHED);
    phone.cameFrom(address, via);
    phone.carrier.add(socket, via === 'mobile');
  }

  function enterClient(req, socket, head) {
    if (!keys) return 503;
    sockets.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {}); // `close` follows
      strangers.add(ws, socket);
    });
  }

  const sockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: limits.message,
    maxFragments: 1000,
    maxBufferedChunks: 4096, // one message can come in a thousand packets
    closeTimeout: timers.closing,
  });

  const strangers = createStrangers(config, (ws, socket, head) => {
    const client = clients.get(hash(head.secret));
    if (!client) return ws.terminate();
    client.phone.serve(client.id, endOf(ws, socket, head.rest), () => ws.readyState !== ws.OPEN, head).catch(logError);
  });

  const pathOf = req => req.url.split('?')[0];
  const doors = { '/share': enterClient, '/share/phone': enterPhone };

  const server = createServer((req, res) => {
    if (req.method !== 'GET' || pathOf(req) !== '/share/whoami') return reply(res, 404, TEXT, '没有这个页面');
    const phone = phoneOf(req);
    return typeof phone === 'number' ? reply(res, phone) : reply(res, 200, TEXT, addressOf(req));
  });
  server.keepAliveTimeout = 150_000; // longer than Caddy keeps its idle connections, so Caddy is the one to close them
  server.on('clientError', (error, socket) => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {}); // an unheard one ends the process; `close` follows
    const enter = req.method === 'GET' && doors[pathOf(req)];
    const status = enter ? enter(req, socket, head) : 404;
    if (status) refuse(socket, status);
  });

  const isStored = () => [...phones.values()].every(phone => phone.usage.isStored());

  return {
    server, // it knows how many connections are open: for the tests, as counts()

    async start() {
      for (const [program, file] of [[server, config.http], [control.server, config.control]]) {
        rmSync(file, { force: true }); // an earlier run may have left it
        await once(program.listen(file), 'listening');
      }
      setInterval(() => phones.forEach(phone => phone.sweep()), timers.sweep).unref();
      setInterval(() => control.isJoined() && phones.forEach(report), timers.report).unref();
    },

    // Closes everything, and waits for a moment until what has gone through is stored.
    async stop() {
      server.close();
      strangers.close();
      phones.forEach(phone => phone.close());
      await new Promise(resolve => {
        setTimeout(resolve, timers.stored);
        onStored = phone => {
          report(phone); // there may be more: to one on its way nothing is added
          if (isStored()) resolve();
        };
        phones.forEach(report);
        if (isStored() || !control.isJoined()) resolve();
      });
      control.close();
    },

    counts() {
      const all = [...phones.values()].map(phone => phone.counts());
      const sum = name => all.reduce((total, counts) => total + counts[name], 0);
      return { strangers: strangers.count(), sites: sum('sites'), lines: sum('lines'), requests: sum('requests') };
    },
  };
}
