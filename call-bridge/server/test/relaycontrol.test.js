// What the relay and the main program tell each other: PROTOCOL.md, "Main program and relay". With the times that stand there.
import './relayclock.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientHash } from './relayclient.js';
import { allClosed, FakeMain, Line, listed, PHONE, sleep, soon, startAll, startBare, until } from './relaymain.js';
import { echo, give } from './relayphone.js';

const KB = 1000;
const MINUTE = 60_000;
const used = (id, down, up, twice = 0) => ({ id, down, up, twice });

test('on each connection the relay first says who waits, always all of them', async t => {
  const { relay, main, go } = await startBare(t, { entry: { state: 'starting' } });
  main.phones.push(listed({ id: 'fake-phone-2', state: 'idle', open: 5, clients: [{ id: 2, hash: clientHash('other') }] }));
  main.list();
  go();
  await main.wanted({ id: PHONE, over: null });
  const second = go({ secret: 'other' });
  await main.wanted({ id: PHONE, over: null }, { id: 'fake-phone-2', over: 5 });
  assert.equal(main.inbox[0].type, 'wanted');

  const again = new FakeMain(relay.control); // it has been started anew
  await again.connect();
  await again.wanted({ id: PHONE, over: null }, { id: 'fake-phone-2', over: 5 });
  assert.equal(again.inbox[0].type, 'wanted');
  await soon(main.closed); // the one that comes last is right
  second.close();
  await again.wanted({ id: PHONE, over: null });
  again.close();
});

test('the relay closes at once what belongs to a client or a phone that is not in the list any more', async t => {
  const { relay, main, phone, go } = await startAll(t);
  main.set({ clients: [{ id: 1, hash: clientHash('secret') }, { id: 2, hash: clientHash('other') }] });
  await sleep(100);
  const first = go({ data: 'x' }), second = go({ secret: 'other', data: 'x' });
  await until(() => first.received && second.received, 'the echo');
  main.set({ clients: [{ id: 2, hash: clientHash('other') }] });
  await soon(first.closed);
  assert.equal(relay.counts().sites, 1);
  assert.equal(second.code, null);
  const late = go({ data: 'x' });
  await soon(late.closed);
  assert.equal(late.received, 0);

  main.list({ phones: [] });
  await soon(second.closed);
  await until(() => phone.state === 'idle', 'the phone to get 401');
  await allClosed(relay);
  assert.deepEqual(main.all('failed'), []);
});

test('a client that is removed before its site is reached leaves nothing behind either', async t => {
  const { relay, main, phone, key, open, go } = await startBare(t);
  const lines = [new Line(await phone.knock({ key, session: `${open}.0` })), new Line(await phone.knock({ key, session: `${open}.0` }))];
  const clients = [go(), go(), go()]; // one without its 1, one without a result, and one that waits
  await Promise.all(lines.map(line => line.order()));
  lines[1].say(1);
  await main.wanted({ id: PHONE, over: null });
  main.set({ clients: [] });
  await soon(Promise.all([...clients.map(client => client.closed), ...lines.map(line => line.over())]));
  await allClosed(relay);
});

test('a client that is removed while it stands still is closed as well', async t => {
  const { relay, main, phone, go } = await startAll(t, { phone: { site: give(1e9) } });
  const client = go();
  await client.opened;
  client.ws.pause();
  await until(() => phone.orders.length === 1, 'the site');
  await sleep(100);
  main.set({ clients: [] });
  await allClosed(relay, 8);
});

test('usage: once a minute what has gone through for each client, and twice what has gone over mobile data', async t => {
  const { main, phone, go } = await startAll(t, { phone: { site: give(30 * KB) } });
  main.phones[0].clients.push({ id: 2, hash: clientHash('other') });
  main.phones[0].seq = 7;
  main.list();
  await sleep(100);
  await Promise.all([go({ data: 'x'.repeat(500) }).closed, go().closed, go({ secret: 'other' }).closed]);
  assert.deepEqual(main.all('usage'), []);
  await sleep(MINUTE);
  const { type, phone: id, seq, clients } = await main.next('usage');
  assert.deepEqual([type, id, seq], ['usage', PHONE, 8]);
  assert.deepEqual(clients.sort((a, b) => a.id - b.id), [used(1, 60 * KB, 500), used(2, 30 * KB, 0)]);

  phone.leave(0, 'mobile');
  await until(() => phone.free.length === 8, 'the phone to be back');
  await go({ data: 'x'.repeat(500) }).closed;
  await sleep(MINUTE);
  const next = await main.next('usage');
  assert.deepEqual([next.seq, next.clients], [9, [used(1, 30 * KB, 500, 30.5 * KB)]]);
  await sleep(3 * MINUTE);
  assert.deepEqual(main.all('usage'), []); // there is nothing to report
});

test('a report comes again until it is stored, and nothing is added to it', async t => {
  const { relay, main, go } = await startAll(t, { isHonest: false, phone: { site: give(KB) } });
  await go().closed;
  await sleep(MINUTE);
  const first = { type: 'usage', phone: PHONE, seq: 1, clients: [used(1, KB, 0)] };
  assert.deepEqual(main.all('usage'), [first]);
  await go().closed;
  await sleep(2 * MINUTE);
  assert.deepEqual(main.all('usage'), [first, first, first]);

  // It has been stored, but the answer was lost: the list says so.
  main.close();
  const again = new FakeMain(relay.control, { isHonest: false });
  again.phones = main.phones;
  again.phones[0].seq = 1;
  await again.connect();
  await sleep(MINUTE);
  const second = { ...first, seq: 2 };
  assert.deepEqual(again.all('usage'), [second]);
  again.send('stored', { phone: PHONE, seq: 1 }); // this is not the one
  again.send('stored', { phone: 'nobody', seq: 2 });
  await sleep(MINUTE);
  assert.deepEqual(again.all('usage'), [second, second]);
  again.send('stored', { phone: PHONE, seq: 2 });
  await sleep(2 * MINUTE);
  assert.deepEqual(again.all('usage'), [second, second]);
  again.close();
});

test('the number of a report always follows the one in the list, also if that begins anew', async t => {
  const { main, go } = await startAll(t, { isHonest: false, entry: { seq: 40 }, phone: { site: give(KB) } });
  await go().closed;
  await sleep(MINUTE);
  assert.equal(main.all('usage').at(-1).seq, 41);
  main.set({ seq: 0 }); // the phone has been removed and paired again
  await sleep(MINUTE);
  assert.deepEqual(main.all('usage').at(-1), { type: 'usage', phone: PHONE, seq: 1, clients: [used(1, KB, 0)] });
});

test('what a phone has used still counts when it is not in the list any more', async t => {
  const { main, go } = await startAll(t, { phone: { site: give(KB) } });
  await go().closed;
  main.list({ phones: [] });
  await sleep(MINUTE);
  assert.deepEqual(main.all('usage'), [{ type: 'usage', phone: PHONE, seq: 1, clients: [used(1, KB, 0)] }]);
});

test('what may still be used goes down at once; at 0 all is closed, and nothing new begins', async t => {
  const left = 300 * KB;
  const { relay, main, phone, go } = await startAll(t, { entry: { left } });
  const quiet = go({ data: 'x' });
  await until(() => quiet.received === 1, 'the echo');
  phone.site = give(1e6, 10 * KB);
  const client = go();
  await soon(Promise.all([client.closed, quiet.closed]));
  assert.ok(client.received <= left + 64 * 1024, `${client.received} bytes`);
  const late = go();
  await soon(late.closed);
  assert.equal(late.received, 0);
  assert.deepEqual(await main.next('failed'), { type: 'failed', phone: PHONE, client: 1, why: 'used_up' });

  main.set({ left: 50 * KB }); // this does not allow yet for what has not been reported
  await sleep(100);
  await soon(go().closed);
  assert.equal((await main.next('failed')).why, 'used_up');
  main.set({ left: 1e9 }); // midnight
  await until(() => phone.free.length === 8, 'the phone to be back');
  const next = go({ isKept: false });
  await next.closed;
  assert.equal(next.received, 1e6);
  await allClosed(relay, 8);
});

test('over mobile data the limit is reached after half of it, and those who wait are told', async t => {
  const left = 400 * KB;
  const { relay, main, phone, key, open, go } = await startBare(t, { entry: { left } });
  const line = new Line(await phone.knock({ key, session: `${open}.0`, via: 'mobile' }));
  const client = go();
  await line.order();
  const waiting = go();
  await main.wanted({ id: PHONE, over: null });
  line.say(1, 0);
  for (let i = 0; i < 30; i++) line.say(Buffer.alloc(10 * KB));
  await soon(Promise.all([client.closed, waiting.closed, line.over()]));
  assert.ok(client.received >= 190 * KB && client.received <= 200 * KB + 64 * 1024, `${client.received} bytes`);
  assert.equal((await main.next('failed')).why, 'used_up');
  await main.wanted();
  await allClosed(relay);
});

test('a limit that has been lowered ends what is open', async t => {
  const { main, go } = await startAll(t);
  const client = go({ data: 'x' });
  await until(() => client.received === 1, 'the echo');
  main.set({ left: -5 });
  await soon(client.closed);
});

test('without the main program the relay goes on with the list it has, and reports when it is back', async t => {
  const { relay, main, go } = await startAll(t, { phone: { site: give(KB) } });
  main.close();
  await main.closed;
  await go().closed;
  await sleep(2 * MINUTE);
  await go().closed;
  const again = new FakeMain(relay.control);
  again.phones = main.phones;
  await again.connect();
  assert.deepEqual(await again.next('from'), { type: 'from', phone: PHONE, address: '198.51.100.7', via: 'wifi' }); // that is only in its memory
  await sleep(MINUTE);
  assert.deepEqual(again.all('usage'), [{ type: 'usage', phone: PHONE, seq: 1, clients: [used(1, 2 * KB, 0)] }]);
  again.close();
});

test('at its end the relay reports once more what is on its way, and then the rest', async t => {
  const { relay, main, go } = await startAll(t, { isHonest: false, phone: { site: give(KB) } });
  await go().closed;
  await sleep(MINUTE);
  const first = await main.next('usage');
  await go().closed;
  await go().closed;
  const end = relay.stop();
  assert.deepEqual(await main.next('usage'), first);
  main.isHonest = true;
  main.store(first);
  await soon(end);
  assert.deepEqual(main.all('usage'), [{ type: 'usage', phone: PHONE, seq: 2, clients: [used(1, 2 * KB, 0)] }]);
});

test('at its end it waits for a second at most, and not at all without a main program', async t => {
  const { relay, main, go } = await startAll(t, { isHonest: false, phone: { site: give(KB) } });
  await go().closed;
  const start = performance.now();
  await relay.stop();
  const waited = performance.now() - start;
  assert.ok(waited >= 1000 && waited < 1200, `${waited} ms`);
  assert.equal(main.all('usage').length, 1);

  const other = await startAll(t, { phone: { site: give(KB) } });
  await other.go().closed;
  other.main.close();
  await sleep(100);
  await soon(other.relay.stop());
});

test('from: where the connections of the phone come from, when that is new', async t => {
  const { main, phone } = await startAll(t);
  assert.deepEqual(await main.next('from'), { type: 'from', phone: PHONE, address: '198.51.100.7', via: 'wifi' });
  phone.leave(0);
  await until(() => phone.free.length === 8, 'the phone to be back');
  phone.address = '198.51.100.8';
  phone.leave(0, 'mobile');
  const last = { type: 'from', phone: PHONE, address: '198.51.100.8', via: 'mobile' };
  assert.deepEqual(await main.next('from'), last);

  const { phones } = main;
  main.list({ phones: [] });
  await until(() => !phone.lines.size, 'the end of its connections');
  main.list({ phones });
  phone.leave(0);
  assert.deepEqual(await main.next('from'), last, 'removed and paired again: the main program has forgotten it');
});

test('while somebody is in a call everything together gets 250,000 bytes a second, and each its share', async t => {
  const site = (socket, { host }) => (host === 'echo.example.com' ? echo : give(4000 * KB))(socket);
  const { relay, main, go } = await startAll(t, { phone: { site } });
  const chat = go({ host: 'echo.example.com', data: 'x' });
  await until(() => chat.received === 1, 'the echo');
  main.list({ calls: true });
  const clients = Array.from({ length: 6 }, () => go());
  const all = () => clients.reduce((sum, { received }) => sum + received, 0);
  await until(() => all() > 0, 'the first bytes');
  const from = all(), start = performance.now();
  await sleep(3000);
  const asked = performance.now();
  await chat.send('y');
  await until(() => chat.received === 2, 'the echo');
  assert.ok(performance.now() - asked <= 400, 'a small question does not wait for the downloads');
  await sleep(2000);
  const rate = (all() - from) / (performance.now() - start) * 1000;
  assert.ok(rate > 235 * KB && rate < 265 * KB, `${rate} bytes a second`);
  const shares = clients.map(({ received }) => received / all());
  assert.ok(Math.min(...shares) > 0.15, `the shares are ${shares}`);

  main.list({ calls: false });
  await Promise.all(clients.map(client => client.closed));
  assert.ok(clients.every(({ received }) => received === 4000 * KB));
  assert.equal(chat.code, null);
  assert.equal(relay.counts().sites, 1);
});
