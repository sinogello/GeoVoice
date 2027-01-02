// The relay for mobile data: how the bytes get from a client to a site and back, and how both ends are closed.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { connect, Socket } from 'node:net';
import { test } from 'node:test';
import { endOf } from '../share/end.js';
import { clientHash, datagram, FakeClient, trojanHead } from './relayclient.js';
import { allClosed, FakeMain, keyHash, Line, listed, newKey, sleep, soon, startAll, startBare, startRelay, until } from './relaymain.js';
import { FakePhone, give, swallow } from './relayphone.js';

const sha = data => createHash('sha256').update(data).digest('hex');

// A client without the library, so that it can do what that never would.
const BYTES = 2, GOODBYE = 8;
const frame = (kind, data) => Buffer.concat([Buffer.from([0x80 | kind, 0x80 | data.length]), Buffer.alloc(4), Buffer.from(data)]);
function bareClient(relay) {
  const socket = connect({ path: relay.at.path, allowHalfOpen: true }).on('error', () => {});
  socket.write(['GET /share HTTP/1.1', 'Host: bridge.test', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, '\r\n'].join('\r\n'));
  socket.write(frame(BYTES, trojanHead('secret', 'example.com', 443)));
  return socket;
}

test('a client reaches a site through the phone, and the bytes go both ways unchanged', async t => {
  const { relay, phone, go } = await startAll(t);
  const data = randomBytes(3e6);
  const client = go({ host: 'www.example.com', port: 8443, data: 'first ' });
  for (let at = 0; at < data.length; at += 1e6) await client.send(data.subarray(at, at + 1e6));
  await until(() => client.received === 6 + data.length, 'the echo');
  assert.equal(sha(client.data), sha(Buffer.concat([Buffer.from('first '), data])));
  assert.deepEqual(phone.orders, [{ host: 'www.example.com', port: 8443, more: 0 }]);
  client.close();
  await client.closed;
  await allClosed(relay, 8);
});

test('a site can be given by its name or its address', async t => {
  const { phone, go } = await startAll(t);
  for (const host of ['198.51.100.20', '2001:db8::20', 'a.example.com']) {
    const client = go({ host, port: 65535, data: 'x' });
    await until(() => client.text === 'x', 'the echo');
  }
  assert.deepEqual(phone.orders.map(order => order.host), ['198.51.100.20', '2001:0db8:0000:0000:0000:0000:0000:0020', 'a.example.com']);
});

test('datagrams go both ways unchanged, and the phone is asked for UDP and not for a site', async t => {
  const { relay, phone, main, go } = await startAll(t, { entry: { udp: true } });
  const datagrams = ['198.51.100.20', '2001:db8::20', 'a.example.com'].map((host, i) => datagram(host, 3478 + i, randomBytes(i * 1000)));
  const client = go({ head: Buffer.concat([trojanHead('secret', 'a.example.com', 0, 3), datagrams[0]]) }); // some clients say no port here
  for (const one of datagrams.slice(1)) await client.send(one);
  const all = Buffer.concat(datagrams);
  await until(() => client.received === all.length, 'the echo');
  assert.ok(client.data.equals(all));
  assert.deepEqual(phone.orders, [{ udp: true, more: 0 }]);

  main.set({ udp: false }); // the owner has put an older app on it
  await soon(go({ head: trojanHead('secret', 'a.example.com', 53, 3) }).closed);
  await client.send(datagrams[1]);
  await until(() => client.received === all.length + datagrams[1].length, 'what is in use to go on');
  assert.equal(phone.orders.length, 1);
});

test('the phone is not woken for UDP if its app cannot do that, or has not said so yet', async t => {
  for (const udp of [false, null, undefined]) {
    const { main, phone, go } = await startAll(t, { entry: { state: 'idle', udp } });
    phone.stop();
    await soon(go({ head: trojanHead('secret', 'a.example.com', 53, 3) }).closed);
    assert.ok(main.inbox.filter(({ type }) => type === 'wanted').every(({ phones }) => !phones.length));
    assert.ok(!main.inbox.some(({ type }) => type === 'failed'));
  }
});

test('UDP goes on when the main program has started again and has not heard of the phone yet', async t => {
  const { main, go } = await startAll(t, { entry: { udp: true } });
  const one = datagram('198.51.100.20', 3478, 'hello');
  for (const change of [{ state: 'unknown', online: null, udp: null }, { state: 'ready', online: true, udp: true }]) {
    main.set(change);
    await sleep(20);
    const client = go({ head: trojanHead('secret', 'a.example.com', 53, 3), data: one });
    await until(() => client.received === one.length, 'the echo');
  }
});

test('the first bytes of a client may come one by one, and what follows them goes to the site', async t => {
  const { go } = await startAll(t);
  const client = go({ head: null });
  for (const byte of Buffer.concat([trojanHead('secret', 'example.com', 443), Buffer.from('hello')])) await client.send(Buffer.from([byte]));
  await until(() => client.text === 'hello', 'the echo');
});

test('what a client says before the site is reached comes after the 0, even if it has gone by then', async t => {
  const { relay, phone, key, open, go } = await startBare(t);
  const line = new Line(await phone.knock({ key, session: `${open}.0` }));
  const client = go({ data: 'one' });
  await line.order();
  await client.send(' two');
  client.close();
  await until(() => client.code !== null, 'the client to go');
  assert.equal(line.data.length, 0);
  line.say(1);
  line.say(0);
  assert.equal(String(await line.take(7)), 'one two');
  await line.over();
  await allClosed(relay);
});

test('the 1, the result and the first data of the site may come in one piece', async t => {
  const { phone, key, open, go } = await startBare(t);
  const line = new Line(await phone.knock({ key, session: `${open}.0` }));
  const client = go();
  await line.order();
  line.say(1, 0, 'welcome');
  await until(() => client.text === 'welcome', 'the data');
});

test('whoever ends first, all that it has sent arrives, and then both are closed', async t => {
  const size = 5e6;
  const { relay, phone, go } = await startAll(t, { phone: { site: give(size) } });
  const client = go();
  await client.closed;
  assert.deepEqual([client.received, client.code], [size, 1000]);

  const got = [];
  phone.site = socket => socket.on('data', data => got.push(data)).resume();
  const data = randomBytes(size);
  const other = go();
  for (let at = 0; at < size; at += 1e6) other.send(data.subarray(at, at + 1e6));
  await other.opened;
  other.close();
  await other.closed;
  await until(() => got.reduce((all, part) => all + part.length, 0) === size, 'all of it');
  assert.equal(sha(Buffer.concat(got)), sha(data));
  await allClosed(relay, 8);
});

test('an end of only one direction is enough: that is all that Caddy passes on', async t => {
  const { relay, phone, key, open, go } = await startBare(t);
  // The phone: it has sent its FIN and could still read.
  const line = new Line(await phone.knock({ key, session: `${open}.0` }));
  line.socket.allowHalfOpen = true;
  const client = go();
  await line.order();
  line.say(1, 0, 'goodbye');
  line.socket.end();
  await client.closed;
  assert.equal(client.text, 'goodbye');
  await line.over();
  await allClosed(relay);

  // The client: the same, and no goodbye before.
  const next = new Line(await phone.knock({ key, session: `${open}.0` }));
  const socket = bareClient(relay);
  socket.write(frame(BYTES, 'hi'));
  await next.order();
  next.say(1, 0);
  socket.end();
  assert.equal(String(await next.take(2)), 'hi');
  await next.over();
  await allClosed(relay);
});

test('what a site has said last arrives, also if the client goes on sending to it', async t => {
  const { relay, phone, go } = await startAll(t, { phone: { site: socket => socket.end(Buffer.alloc(100_000)) } });
  const client = go();
  await client.opened;
  client.ws.pause();
  await until(() => phone.orders.length === 1 && phone.lines.size === 8 && phone.free.length === 8, 'the site to go');
  await client.send('x');
  await sleep(50);
  client.ws.resume();
  await client.closed;
  assert.equal(client.received, 100_000);
  await allClosed(relay, 8);
});

test('what a client has said last arrives, also if the site goes on talking', async t => {
  const { relay, phone, key, open, go } = await startBare(t, { timers: { closing: 1500 } });
  const talk = async () => {
    const line = new Line(await phone.knock({ key, session: `${open}.0` })), troubles = [];
    line.socket.allowHalfOpen = true;
    line.socket.on('error', error => troubles.push(error.code));
    const client = go({ data: 'my last words' });
    await line.order();
    line.say(1, 0);
    client.close();
    await client.closed;
    await line.over();
    // For Caddy a closed door would be the end of both directions, and of what is on its way to the phone.
    for (let i = 0; i < 20; i++) {
      line.say(Buffer.alloc(1000));
      await sleep(5);
    }
    assert.equal(String(line.data), 'my last words');
    assert.deepEqual([troubles, relay.counts().lines], [[], 1]);
    return line;
  };
  (await talk()).socket.end();
  await allClosed(relay);

  // It is not fetched for ever, and a phone that has died does not stay.
  const line = await talk();
  line.say(Buffer.alloc(100_000));
  await soon(allClosed(relay));
  await talk();
  await allClosed(relay);
});

test('a client that is still sending when the site goes is told so at once', async t => {
  const { relay, phone, go } = await startAll(t, { timers: { closing: 60_000 }, phone: { site: swallow } });
  const client = go();
  for (let i = 0; i < 5; i++) client.send(Buffer.alloc(1e6));
  await until(() => phone.orders.length === 1, 'the site');
  await sleep(100); // now nothing moves any more
  for (const { socket, order } of phone.lines) if (order) socket.destroy();
  await client.closed;
  assert.equal(client.code, 1000);
  await allClosed(relay, 8);
});

test('a client that reads nothing any more, and then ends, leaves nothing behind', async t => {
  const { relay, phone } = await startAll(t, { phone: { site: give(1e9) } });
  const socket = bareClient(relay);
  await until(() => phone.orders.length === 1, 'the site');
  await sleep(100);
  socket.end();
  await allClosed(relay, 8);
});

test('when a client has said goodbye its site is closed at once, even if it does not go itself', async t => {
  const { relay, phone } = await startAll(t, { timers: { closing: 60_000 }, phone: { site: give(1e9) } });
  const socket = bareClient(relay).resume();
  await until(() => socket.bytesRead > 1e6, 'the download');
  socket.write(frame(GOODBYE, []));
  await until(() => relay.counts().sites === 0 && phone.free.length === phone.lines.size, 'the site to be closed');
  socket.destroy();
  await allClosed(relay, 8);
});

test('a client or a phone that vanishes in the middle leaves nothing behind', async t => {
  const { relay, phone, go } = await startAll(t, { phone: { site: give(1e9) } });
  const clients = Array.from({ length: 5 }, () => go({ isKept: false }));
  await until(() => clients.every(client => client.received > 1e6), 'the downloads');
  clients.slice(0, 3).forEach(client => client.cut());
  await until(() => relay.counts().sites === 2, 'three to be closed');
  for (const line of phone.lines) line.socket.destroy();
  await Promise.all(clients.map(client => client.closed));
  await allClosed(relay, 8);
});

test('an end that is destroyed is over as well, and what had come from it can still be read', async () => {
  const socket = new Socket();
  const { from } = endOf(socket, socket, Buffer.from('last words'));
  socket.destroy();
  assert.equal(String(Buffer.concat(await from.toArray())), 'last words');
});

test('what is no Trojan, or has no secret of a client, is closed without reaching the phone', async t => {
  const { relay, phone, go } = await startAll(t);
  const head = trojanHead('secret', 'example.com', 443);
  const changed = (at, ...bytes) => Buffer.concat([head.subarray(0, at), Buffer.from(bytes), head.subarray(at + bytes.length)]);
  const nonsense = {
    'another secret': trojanHead('other', 'example.com', 443),
    'upper case': Buffer.concat([Buffer.from(head.subarray(0, 56).toString().toUpperCase()), head.subarray(56)]),
    'no CR LF after the secret': changed(56, 0, 0),
    'an unknown command': trojanHead('secret', 'example.com', 443, 2),
    'an unknown kind of address': changed(59, 2),
    'a name without a letter': changed(60, 0),
    'a name with a blank': changed(61, 0x20),
    'a name with a line break': changed(61, 0x0a),
    'port 0': trojanHead('secret', 'example.com', 0),
    'no CR LF at the end': changed(head.length - 2, 0, 0),
    HTTP: Buffer.from('GET / HTTP/1.1\r\nHost: bridge.test\r\nUser-Agent: nobody in particular\r\n\r\n'),
  };
  for (const [name, bytes] of Object.entries(nonsense)) {
    const client = go({ head: bytes });
    await client.closed;
    assert.equal(client.received, 0, name);
  }
  assert.deepEqual(phone.orders, []);
  await allClosed(relay, 8);
});

test('a message of more than 1 MiB is refused, one of 1 MiB is not, and nothing is compressed', async t => {
  const { go } = await startAll(t);
  const client = go({ data: '' });
  await client.send(Buffer.alloc(1024 * 1024));
  await until(() => client.received === 1024 * 1024, 'the echo');
  assert.equal(client.ws.extensions, '');
  client.send(Buffer.alloc(1024 * 1024 + 1));
  await client.closed;
  assert.equal(client.code, 1009);

  const stranger = go({ head: Buffer.alloc(1024 * 1024 + 1) });
  await stranger.closed;
  assert.equal(stranger.code, 1009);
});

test('as long as there has been no list, everybody gets 503', async t => {
  const relay = await startRelay(t);
  const phone = new FakePhone(relay.at);
  const client = new FakeClient(relay.at);
  await client.closed;
  assert.deepEqual([client.status, (await phone.knock({ key: newKey(), session: '1.0' })).status, await phone.whoami(newKey())], [503, 503, 503]);

  const main = await new FakeMain(relay.control).connect();
  await main.wanted();
  main.list({ phones: [] });
  await until(async () => await phone.whoami(newKey()) === 401, 'the list');
  const other = new FakeClient(relay.at);
  await other.closed;
  assert.deepEqual([other.status, (await phone.knock({ key: newKey(), session: '1.0' })).status], [null, 401]);
  main.close();
});

test('/share/whoami says from where the phone has come', async t => {
  const { phone, key } = await startBare(t);
  assert.equal(await phone.whoami(key), '198.51.100.7');
  assert.equal(await phone.whoami(newKey()), 401);
});

test('there is nothing else to be had', async t => {
  const { relay, phone, key, go } = await startBare(t);
  const status = (target, method) => new Promise(resolve => {
    const req = phone.request(target, { Authorization: `Bearer ${key}` });
    req.method = method;
    req.on('response', res => resolve(res.resume().statusCode)).end();
  });
  assert.deepEqual(await Promise.all(['/', '/share', '/share/phone', '/api/me'].map(target => status(target, 'GET'))), [404, 404, 404, 404]);
  assert.equal(await status('/share/whoami', 'POST'), 404);
  for (const path of ['/', '/ws/client', '/share/whoami']) {
    const client = go({ path });
    await client.closed;
    assert.equal(client.status, 404, path);
  }
  await allClosed(relay);
});

test('two phones and their clients have nothing to do with each other', async t => {
  const { main, relay, go } = await startAll(t);
  const key = newKey(), open = Date.now();
  main.phones.push(listed({ id: 'fake-phone-2', key: keyHash(key), open, state: 'ready', clients: [{ id: 7, hash: clientHash('other') }] }));
  main.list();
  const second = new FakePhone(relay.at, { site: socket => socket.end('from the second one') });
  t.after(() => second.stop());
  await until(async () => (await second.whoami(key)) !== 401, 'the list');
  second.wake(open, key);
  await until(() => second.free.length === 8, 'its connections');
  const clients = [go({ data: 'x' }), go({ secret: 'other' })];
  await clients[1].closed;
  await until(() => clients[0].text === 'x', 'the echo');
  assert.equal(clients[1].text, 'from the second one');
});
