// Who is let in, how a client gets a connection of the phone, and when the phone is woken: PROTOCOL.md, from "The connections of the phone" to
// "How a client gets a connection". With the times that stand there.
import './relayclock.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trojanHead } from './relayclient.js';
import { allClosed, keyHash, Line, newKey, PHONE, sleep, soon, startAll, startBare, until } from './relaymain.js';
import { give } from './relayphone.js';

// A connection of the phone with this count, by hand.
const openLine = async ({ phone, key, open }, count = 0, more) => new Line(await phone.knock({ key, session: `${open}.${count}`, ...more }));

// Says something now and then, until the test is over or this has been called.
function keepTalking(t, line) {
  const beat = setInterval(() => line.say('.'), 1000);
  t.after(() => clearInterval(beat));
  return () => clearInterval(beat);
}

// Checks for how many seconds somebody has been left waiting, `from` a time.
function checkTime(from, seconds) {
  const waited = (performance.now() - from) / 1000;
  assert.ok(waited >= seconds - 0.05 && waited < seconds + 0.5, `${waited} s and not ${seconds}`);
}

test('only the last key of a phone opens the door, and only for its number', async t => {
  const { phone, main, key, open } = await startBare(t);
  const status = async options => {
    const { status, socket } = await phone.knock({ key, session: `${open}.0`, ...options });
    socket?.destroy();
    return status;
  };
  assert.equal(await status(), 101);
  assert.equal(await status({ key: newKey() }), 401);
  assert.equal(await status({ key: '' }), 401);
  assert.equal(await status({ session: `${open - 1}.0` }), 409);
  for (const session of ['', 'x.0', `${open}`, `${open}.`, `${open}.-1`, `${open}.0.0`, `${open}.99999999999`]) assert.equal(await status({ session }), 400, session);
  assert.equal(await status({ via: 'cable' }), 400);
  assert.equal(await status({ upgrade: 'websocket' }), 400);

  main.set({ open: open + 10_000, key: null });
  await until(async () => await status() === 401, 'the old key to be forgotten');
});

test('a stranger has 10 s to say its secret, and when there are 300 the oldest one goes', async t => {
  const { relay, go } = await startAll(t);
  const start = performance.now();
  const strangers = [];
  for (let i = 0; i < 300; i++) {
    strangers.push(go({ head: i % 2 ? Buffer.from('0123456789abcdef') : null }));
    await strangers[i].opened;
  }
  await until(() => relay.counts().strangers === 300, 'all of them');
  const client = go({ data: 'x' });
  await until(() => client.text === 'x', 'the echo: nobody can keep a client out');
  assert.equal(strangers.filter(({ code }) => code !== null).length, 1);
  assert.notEqual(strangers[0].code, null);
  await strangers[1].closed;
  const waited = performance.now() - start;
  assert.ok(waited >= 10_000 && waited < 15_000, `${waited} ms`);
  await Promise.all(strangers.map(stranger => stranger.closed));
  await until(() => relay.counts().strangers === 0, 'nobody to be left');
  assert.equal(client.code, null);
});

test('strangers cannot fill the memory: when it is too much the one that has sent the most goes', async t => {
  const { relay, go } = await startAll(t, { limits: { unknown: 100_000 } });
  const half = Buffer.from([0x02, 0xff, 0, 0, 0, 0, 0, 0x0f, 0xff, 0xff, 1, 2, 3, 4]); // the beginning of a large message
  const begin = async bytes => {
    const stranger = go({ head: null });
    await stranger.opened;
    stranger.ws._socket.write(Buffer.concat([half, Buffer.alloc(bytes)]));
    return stranger;
  };
  const slow = await begin(0);
  for (let i = 0; i < 1000 && slow.code === null; i++) {
    slow.ws._socket.write('.'); // each of these takes more memory than it seems
    await new Promise(setImmediate);
  }
  assert.notEqual(slow.code, null);

  const strangers = [await begin(30_000), await begin(50_000), await begin(40_000)];
  await soon(strangers[1].closed);
  assert.equal(relay.counts().strangers, 2);
  const client = go({ data: 'x' });
  await until(() => client.text === 'x', 'the echo');
});

test('the newest free connection is taken first, and each carries one site', async t => {
  const all = await startBare(t);
  const lines = [await openLine(all), await openLine(all), await openLine(all)].reverse();
  const clients = [];
  for (const host of ['a.example.com', 'b.example.com']) {
    clients.push(all.go({ host }));
    const line = lines[clients.length - 1];
    assert.deepEqual(await line.order(), { host, port: 443, more: 0 });
    line.say(1, 0, host);
    await until(() => clients.at(-1).text === host, 'the site');
  }
  assert.equal(lines[2].data.length, 0);
  clients[0].close();
  await lines[0].over();
  assert.equal(lines[1].isOver, false);
});

test('whoever waits is served in the order of arrival, and the phone hears how many are left', async t => {
  const all = await startBare(t);
  const hosts = ['a.example.com', 'b.example.com', 'c.example.com'];
  for (const [i, host] of hosts.entries()) {
    all.go({ host });
    await until(() => all.relay.counts().requests === i + 1, 'the client to wait');
  }
  for (const [i, host] of hosts.entries()) {
    const line = await openLine(all);
    assert.deepEqual(await line.order(), { host, port: 443, more: 2 - i });
    line.say(1);
  }
});

test('each result but 0 closes the client and is reported in a word', async t => {
  const { phone, main, go } = await startAll(t);
  for (const [result, why] of [[1, 'no_mobile'], [2, 'refused'], [3, 'no_name'], [4, 'no_site'], [5, 'slow'], [9, 'no_answer']]) {
    phone.result = result;
    const client = go({ data: 'x' });
    await soon(client.closed);
    assert.deepEqual(await main.next('failed'), { type: 'failed', phone: PHONE, client: 1, why });
    assert.deepEqual([client.received, client.code], [0, 1000]);
  }
  assert.equal(phone.orders.length, 6);
});

test('a phone has 32 free connections at most', async t => {
  const { relay, phone, key, open, go } = await startBare(t);
  const knock = () => phone.knock({ key, session: `${open}.0` });
  const lines = await Promise.all(Array.from({ length: 40 }, knock));
  assert.deepEqual([lines.filter(({ status }) => status === 101).length, lines.filter(({ status }) => status === 503).length], [32, 8]);
  assert.equal(relay.counts().lines, 32);
  go();
  await until(() => relay.counts().requests === 1, 'one to be used');
  assert.equal((await knock()).status, 101);
});

test('a higher session ends the free connections of the one before, and a lower one gets 409', async t => {
  const all = await startBare(t);
  const free = await openLine(all, 9), asked = await openLine(all, 9), used = await openLine(all, 9);
  all.go();
  await used.order();
  used.say(1, 0);
  const client = all.go();
  await asked.order();
  const next = await openLine(all, 10); // 10 is more than 9, as a number
  await free.over();
  await asked.over(); // nobody has begun with its site yet
  await next.order();
  next.say(1, 0, 'here');
  await until(() => client.text === 'here', 'the client to go on with the new one');
  assert.equal(used.isOver, false);
  const knock = count => all.phone.knock({ key: all.key, session: `${all.open}.${count}` });
  assert.deepEqual([(await knock(9)).status, (await knock(10)).status], [409, 101]);
});

test('a new number is a higher session too, whatever the count', async t => {
  const all = await startBare(t);
  const old = await openLine(all, 5);
  const key = newKey(), open = all.open + 10_000;
  all.main.set({ open, key: keyHash(key), state: 'starting' });
  await sleep(200);
  assert.equal(old.isOver, false); // as long as there is nothing better it will do
  const next = await openLine({ ...all, open, key });
  await old.over();
  all.go();
  await next.order();
});

test('if the way turns out to be dead when there is a new number already, that one will do', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const old = await openLine(all);
  main.set({ open: open + 10_000, key: keyHash(newKey()), state: 'starting' });
  await sleep(200);
  const start = performance.now();
  go();
  await old.order();
  await old.over();
  checkTime(start, 3);
  await main.wanted({ id: PHONE, over: null });
});

test('what is in use from an earlier session is closed after 30 s without data, and nothing else is', async t => {
  const all = await startBare(t);
  const busy = await openLine(all), quiet = await openLine(all);
  const clients = [all.go(), all.go()];
  await Promise.all([busy.order(), quiet.order()]);
  busy.say(1, 0);
  quiet.say(1, 0);
  const current = await openLine(all, 1);
  const client = all.go();
  await current.order();
  current.say(1, 0);
  const stop = keepTalking(t, busy);
  const start = performance.now();
  await sleep(29_000);
  assert.equal(quiet.isOver, false);
  await until(() => quiet.isOver, 'the quiet one to be closed');
  assert.ok(performance.now() - start < 32_000);
  await sleep(60_000);
  assert.deepEqual([busy.isOver, current.isOver, client.code], [false, false, null]); // the last one is as quiet, but nothing is wrong with it
  assert.equal(clients.filter(({ code }) => code === null).length, 1);
  stop();
  await sleep(32_000);
  assert.equal(busy.isOver, true);
  assert.equal(all.relay.counts().sites, 1);
});

test('with UDP it is closed after 3 s without a word from the phone, however much the client sends, and the client gets another one', async t => {
  const all = await startBare(t, { entry: { udp: true } });
  const go = () => all.go({ head: trojanHead('secret', 'a.example.com', 53, 3) });
  const busy = await openLine(all), lost = await openLine(all);
  const clients = [go(), go()];
  for (const line of [busy, lost]) {
    assert.equal((await line.order()).udp, true);
    line.say(1, 0);
  }
  keepTalking(t, busy);
  const sending = setInterval(() => clients.forEach(client => client.send('.')), 200);
  t.after(() => clearInterval(sending));
  await sleep(60_000);
  assert.deepEqual([busy.isOver, lost.isOver], [false, false]); // there are sites that never answer
  lost.say('the last that comes through the Wi-Fi');
  const start = performance.now();
  const next = await openLine(all, 1);
  await until(() => lost.isOver, 'the lost one to be closed');
  const took = (performance.now() - start) / 1000;
  assert.ok(took > 2.9 && took < 4.5, `${took} s`);
  await until(() => clients.some(({ code }) => code !== null), 'its client to hear of it');
  go();
  assert.deepEqual(await next.order(), { udp: true, more: 0 });
  next.say(1, 0);
  await sleep(60_000);
  assert.deepEqual([busy.isOver, next.isOver], [false, false]);
});

test('a new number alone ends nothing that is in use, but another way does', async t => {
  const all = await startBare(t);
  const quiet = await openLine(all, 3); // the phone has changed its way before
  const client = all.go();
  await quiet.order();
  quiet.say(1, 0);
  const key = newKey(), open = all.open + 10_000;
  const anew = { ...all, open, key };
  all.main.set({ open, key: keyHash(key) }); // as when the owner presses 测试
  await sleep(200);
  const next = await openLine(anew);
  await sleep(60_000);
  assert.deepEqual([quiet.isOver, client.code, next.isOver], [false, null, false]);
  quiet.say('still here');
  await until(() => client.text === 'still here', 'its data');

  await openLine(anew, 1);
  await next.over();
  await sleep(29_000);
  assert.equal(quiet.isOver, false);
  await until(() => quiet.isOver, 'the quiet one to be closed');
});

test('a phone that has gone another way before it first comes with its new number has gone another way', async t => {
  const ways = [
    { count: 1, address: '198.51.100.7', via: 'wifi' },
    { count: 0, address: '203.0.113.7', via: 'wifi' },
    { count: 0, address: '198.51.100.7', via: 'mobile' },
  ];
  for (const { count, address, via } of ways) {
    const all = await startBare(t);
    const quiet = await openLine(all);
    all.go();
    await quiet.order();
    quiet.say(1, 0);
    const key = newKey(), open = all.open + 10_000;
    all.main.set({ open, key: keyHash(key) });
    await sleep(200);
    all.phone.address = address;
    await openLine({ ...all, open, key }, count, { via });
    await sleep(29_000);
    assert.equal(quiet.isOver, false);
    await until(() => quiet.isOver, 'the quiet one to be closed');
  }
});

test('when the way was dead, what is in use and quiet does not outlast the new number', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const dead = await openLine(all), quiet = await openLine(all);
  go();
  await quiet.order();
  quiet.say(1, 0);
  const client = go();
  await dead.order();
  await main.wanted({ id: PHONE, over: open });
  const key = newKey();
  main.set({ open: open + 10_000, key: keyHash(key), state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  const next = await openLine({ ...all, open: open + 10_000, key });
  await next.order();
  next.say(1, 0);
  assert.equal(client.code, null);
  assert.equal(quiet.isOver, false);
  await sleep(32_000);
  assert.deepEqual([quiet.isOver, next.isOver], [true, false]);
});

test('a way that has only stood still for a moment was not dead: the quiet ones outlast the new number', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const asked = await openLine(all), busy = await openLine(all), quiet = await openLine(all);
  const clients = [go(), go()];
  for (const line of [quiet, busy]) {
    await line.order();
    line.say(1, 0);
  }
  go();
  await asked.order();
  await main.wanted({ id: PHONE, over: open });
  busy.say('.'); // and there it is again
  const key = newKey();
  main.set({ open: open + 10_000, key: keyHash(key), state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  await openLine({ ...all, open: open + 10_000, key });
  await sleep(60_000);
  assert.deepEqual([quiet.isOver, ...clients.map(({ code }) => code)], [false, null, null]);
});

test('a phone that comes back with the same number has not been dead: its quiet ones stay', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const dead = await openLine(all), quiet = await openLine(all);
  go();
  await quiet.order();
  quiet.say(1, 0);
  const client = go();
  await dead.order();
  await main.wanted({ id: PHONE, over: open }); // for some seconds nothing has come
  client.close();
  await main.wanted();
  await openLine(all);
  const key = newKey();
  main.set({ open: open + 10_000, key: keyHash(key) });
  await sleep(200);
  await openLine({ ...all, open: open + 10_000, key });
  await sleep(60_000);
  assert.equal(quiet.isOver, false);
});

test('a way is dead even if something still comes over the one before', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const use = async line => {
    go();
    await line.order();
    line.say(1, 0);
  };
  const before = await openLine(all);
  await use(before);
  const dead = await openLine(all, 1), quiet = await openLine(all, 1);
  await use(quiet);
  go();
  await dead.order();
  await main.wanted({ id: PHONE, over: open });
  before.say('.');
  const key = newKey();
  main.set({ open: open + 10_000, key: keyHash(key), state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  await openLine({ ...all, open: open + 10_000, key });
  assert.equal(quiet.isOver, false);
  await sleep(32_000);
  assert.equal(quiet.isOver, true);
});

test('a free connection is closed after 3 minutes: the phone has long put another one in its place', async t => {
  const all = await startBare(t);
  const old = await openLine(all), used = await openLine(all);
  const client = all.go();
  await used.order();
  used.say(1, 0);
  await sleep(100_000);
  const next = await openLine(all);
  await sleep(79_000);
  assert.equal(old.isOver, false);
  await until(() => old.isOver, 'the old one to be closed');
  await sleep(60_000);
  assert.deepEqual([used.isOver, client.code, next.isOver], [false, null, false]);
});

test('a free connection that says something, or is asked and says anything but 1, is closed, and the client gets the next one', async t => {
  const all = await startBare(t);
  const chatty = await openLine(all);
  chatty.say('hello');
  await chatty.over();
  const good = await openLine(all), gone = await openLine(all), wrong = await openLine(all);
  const client = all.go();
  await wrong.order();
  wrong.say(0);
  await wrong.over();
  await gone.order();
  gone.socket.destroy();
  await good.order();
  good.say(1, 0, 'welcome');
  await until(() => client.text === 'welcome', 'the site');
  assert.deepEqual(all.main.all('failed'), []);
});

test('after the 1 a site is never given to another connection', async t => {
  const all = await startBare(t);
  const second = await openLine(all), first = await openLine(all);
  const client = all.go();
  await first.order();
  first.say(1);
  await sleep(200);
  first.socket.destroy();
  await soon(client.closed);
  assert.equal((await all.main.next('failed')).why, 'no_answer');
  assert.equal(second.data.length, 0);
});

test('for the result the relay waits 12 s', async t => {
  const all = await startBare(t);
  const line = await openLine(all);
  const client = all.go();
  await line.order();
  line.say(1);
  const start = performance.now();
  await client.closed;
  checkTime(start, 12);
  assert.equal((await all.main.next('failed')).why, 'no_answer');
  await line.over();
});

test('idle, or nobody knows: the phone needs a new number at once', async t => {
  for (const state of ['idle', 'unknown']) {
    const { main, go, open } = await startBare(t, { entry: { state } });
    const start = performance.now();
    const client = go();
    await soon(main.wanted({ id: PHONE, over: open }));
    main.set({ open: open + 20_000, state: 'starting' }); // the new number has been made
    await main.wanted({ id: PHONE, over: null });
    await client.closed;
    checkTime(start, 10);
    assert.equal((await main.next('failed')).why, 'no_answer');
    await main.wanted();
  }
});

test('a phone that never had a number needs one that is higher than 0', async t => {
  const { main, go } = await startBare(t, { entry: { state: 'idle', open: null, key: null } });
  go();
  await main.wanted({ id: PHONE, over: 0 });
});

test('starting: the client waits for 10 s, and the last number will do', async t => {
  const { main, go } = await startBare(t, { entry: { state: 'starting' } });
  const start = performance.now();
  await go().closed;
  checkTime(start, 10);
  assert.equal((await main.next('failed')).why, 'no_answer');
  assert.deepEqual(main.all('wanted').map(({ phones }) => phones), [[], [{ id: PHONE, over: null }], []]);
});

test('ready: a new number only if nothing at all has come from the phone for 3 s', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const line = await openLine(all);
  go();
  await line.order();
  line.say(1, 0);
  const stop = keepTalking(t, line); // something comes, over another connection
  go();
  await sleep(6000);
  await main.wanted({ id: PHONE, over: null });
  stop();
  const start = performance.now();
  await main.wanted({ id: PHONE, over: open });
  assert.ok(performance.now() - start > 2000);
  const late = await openLine(all); // it was only very slow
  await late.order();
  await main.wanted();
});

test('a phone that comes back by itself is not woken again for the next one who waits', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  go();
  await main.wanted({ id: PHONE, over: open });
  const line = await openLine(all, 1);
  await line.order();
  await main.wanted();
  go();
  await main.wanted({ id: PHONE, over: null });
});

test('ready: the 3 s begin when it gets ready, not when the client comes', async t => {
  const { main, go, open } = await startBare(t, { entry: { state: 'starting' } });
  go();
  await sleep(6000);
  main.set({ state: 'ready' });
  await sleep(2500);
  await main.wanted({ id: PHONE, over: null });
  await sleep(700);
  await main.wanted({ id: PHONE, over: open });
});

test('failed: for 30 s everybody is closed at once, after that the phone needs a new number', async t => {
  const { main, go, open } = await startBare(t, { entry: { state: 'starting' } });
  const early = go();
  await main.wanted({ id: PHONE, over: null });
  main.set({ state: 'failed' });
  await soon(early.closed);
  assert.equal((await main.next('failed')).why, 'no_answer');
  main.set({ why: 'no_signal' }); // in case the list says it
  await sleep(29_000);
  await soon(go().closed);
  assert.equal((await main.next('failed')).why, 'no_signal');
  await sleep(1000);
  go();
  await main.wanted({ id: PHONE, over: open });

  main.set({ open: open + 20_000, state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  main.set({ state: 'failed' }); // again, and its 30 s begin anew
  await main.wanted();
  await sleep(20_000);
  await soon(go().closed);
  await main.wanted();
});

test('not online: everybody is closed at once; nobody knows: they wait', async t => {
  const { main, go } = await startBare(t, { entry: { online: false } });
  await soon(go().closed);
  assert.equal((await main.next('failed')).why, 'offline');
  main.set({ online: null });
  go();
  await main.wanted({ id: PHONE, over: null });
});

test('a free connection is used whatever the list says', async t => {
  const { main, phone, go } = await startAll(t);
  for (const change of [{ online: false }, { online: true, state: 'failed' }, { state: 'idle' }, { state: 'unknown' }]) {
    main.set(change);
    await sleep(100);
    const client = go({ data: 'x' });
    await until(() => client.text === 'x', 'the echo');
    await until(() => phone.free.length === 8, 'another free one');
  }
  assert.deepEqual(main.all('failed'), []);
});

test('a dead way: after 3 s its free connections are closed, and the client waits again with what is left of its 10 s', async t => {
  const { relay, main, phone, go, open } = await startAll(t);
  phone.die();
  let start = performance.now();
  const client = go({ data: 'x' });
  await main.wanted({ id: PHONE, over: open });
  checkTime(start, 3);
  assert.equal(relay.counts().lines, 0);
  const key = newKey();
  main.set({ open: open + 20_000, key: keyHash(key), state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  phone.wake(open + 20_000, key);
  await until(() => client.text === 'x', 'the echo');
  assert.equal(phone.orders.length, 1);

  phone.die();
  start = performance.now();
  await go().closed;
  checkTime(start, 10);
  assert.equal((await main.next('failed')).why, 'no_answer');
});

test('a slow way is not a dead one: as long as something comes the 1 may take its time', async t => {
  const all = await startBare(t);
  const { main, go } = all;
  const free = await openLine(all), slow = await openLine(all), busy = await openLine(all);
  go();
  await busy.order();
  busy.say(1, 0);
  keepTalking(t, busy);
  const client = go();
  await slow.order();
  await sleep(8000);
  assert.deepEqual([slow.isOver, free.isOver], [false, false]);
  slow.say(1, 0, 'at last');
  await until(() => client.text === 'at last', 'the site');
  await sleep(5000);
  assert.equal(free.isOver, false);
  assert.deepEqual(main.all('wanted').map(({ phones }) => phones), [[]]);
});

test('something comes, but not the 1 in 10 s: a router has forgotten the free connections, and the phone connects anew', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const free = await openLine(all), dead = await openLine(all), busy = await openLine(all);
  const stream = go();
  await busy.order();
  busy.say(1, 0);
  keepTalking(t, busy);
  const start = performance.now();
  const first = go();
  await dead.order();
  await sleep(9000);
  const second = go({ data: 'x' });
  await free.order();
  await first.closed;
  checkTime(start, 10);
  assert.equal((await main.next('failed')).why, 'no_answer');
  await main.wanted({ id: PHONE, over: open }); // the second one still waits, and does not go through the same again
  await Promise.all([dead.over(), free.over()]);

  const key = newKey();
  main.set({ open: open + 10_000, key: keyHash(key), state: 'starting' });
  await main.wanted({ id: PHONE, over: null });
  const next = await openLine({ ...all, open: open + 10_000, key });
  await next.order();
  next.say(1, 0, 'here');
  await until(() => second.text === 'here', 'the second one to be served');
  const before = stream.received;
  await until(() => stream.received > before, 'the stream to go on');
});

test('a phone that is ready and opens nothing for 10 s connects anew as well, also if something comes from those in use', async t => {
  const all = await startBare(t);
  const { main, go, open } = all;
  const busy = await openLine(all);
  go();
  await busy.order();
  busy.say(1, 0);
  keepTalking(t, busy);
  const start = performance.now();
  const first = go();
  await main.wanted({ id: PHONE, over: null }); // it has no free one here, and believes that it has
  await sleep(9000);
  go();
  await first.closed;
  checkTime(start, 10);
  await main.wanted({ id: PHONE, over: open });
  assert.equal(busy.isOver, false);
});

test('a phone that opens connections, only not enough of them, is slow as well and need not connect anew', async t => {
  const all = await startBare(t);
  const { main, go } = all;
  const first = go(), second = go();
  await sleep(2000);
  const line = await openLine(all);
  await line.order();
  line.say(1, 0);
  keepTalking(t, line);
  await sleep(7000);
  go();
  await second.closed;
  await sleep(200);
  assert.equal(first.code, null);
  assert.deepEqual(main.all('wanted').at(-1).phones, [{ id: PHONE, over: null }]);
});

test('a phone that has not been ready for the whole 10 s is only slow', async t => {
  const all = await startBare(t);
  const { main, go } = all;
  const busy = await openLine(all);
  go();
  await busy.order();
  busy.say(1, 0);
  keepTalking(t, busy);
  const assertWaits = async () => {
    await sleep(200);
    assert.deepEqual(main.all('wanted').at(-1).phones, [{ id: PHONE, over: null }]);
  };
  main.set({ state: 'starting' });
  const first = go();
  await sleep(9000);
  const second = go();
  await first.closed;
  await assertWaits();
  main.set({ state: 'ready' });
  await sleep(8000);
  go();
  await second.closed;
  await assertWaits();
});

test('a 1 that is missing says nothing about the free connections if the phone has had little time for it', async t => {
  const all = await startBare(t, { entry: { state: 'starting' } });
  const start = performance.now();
  const client = all.go();
  await sleep(8000);
  const asked = await openLine(all), free = await openLine(all); // the client that waits gets the first one
  await asked.order();
  await client.closed;
  checkTime(start, 10);
  await asked.over();
  await sleep(200);
  assert.equal(free.isOver, false);
});

test('a new connection of the phone is a sign of life as well', async t => {
  const all = await startBare(t);
  const slow = await openLine(all);
  all.go();
  await slow.order();
  let start;
  for (let i = 0; i < 3; i++) {
    await sleep(2000);
    start = performance.now();
    await openLine(all);
  }
  assert.equal(slow.isOver, false);
  await slow.over();
  checkTime(start, 3);
});

test('a client that goes away while it waits is not waited for', async t => {
  const { relay, main, go } = await startBare(t, { entry: { state: 'starting' } });
  const client = go({ data: 'x' });
  await main.wanted({ id: PHONE, over: null });
  client.close();
  await soon(main.wanted());
  await allClosed(relay);
  assert.deepEqual(main.all('failed'), []);
});

test('200 clients at the same time, and one more takes the place of the one that has been quiet for the longest', async t => {
  const { relay, phone, go } = await startAll(t);
  const clients = [];
  for (let i = 0; i < 200; i++) {
    clients.push(go({ data: 'x' }));
    await until(() => clients[i].text === 'x', 'the echo');
  }
  await clients[0].send('y'); // so the second one is the quietest now
  await until(() => clients[0].text === 'xy', 'the echo');
  const more = go({ data: 'x' });
  await until(() => more.text === 'x', 'the echo');
  await soon(clients[1].closed);
  assert.equal(relay.counts().sites, 200);
  assert.equal(clients.filter(({ code }) => code !== null).length, 1);
  await until(() => phone.lines.size === 200 + 8, 'the connections');
});

test('150 clients that come at once are all served', async t => {
  const { relay, phone, go } = await startAll(t, { phone: { connect: 300, reach: 200, site: give(1000) } });
  const clients = [];
  for (let i = 0; i < 15; i++) {
    clients.push(...Array.from({ length: 10 }, () => go()));
    await sleep(50); // on a Mac no more than 128 can stand at the door of a socket
  }
  await Promise.all(clients.map(client => client.closed));
  assert.deepEqual(clients.map(client => client.received), Array(150).fill(1000));
  assert.ok(Math.max(...phone.orders.map(order => order.more)) > 50);
  await until(() => phone.free.length === phone.lines.size, 'the sites to be closed');
  await allClosed(relay, phone.lines.size);
});
