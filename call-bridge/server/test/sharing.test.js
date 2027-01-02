// Sharing mobile data: what the page sees and may do, what is stored, and the link to the relay. Waking the phone is in sharewake.test.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadConfig } from '../config.js';
import { createSharing } from '../sharing.js';
import { openStore } from '../store.js';
import { App, pairApp } from './app.js';
import { addClient, openShared, Relay, SHARE, shown } from './fakerelay.js';
import { addUser, as, fakeEnv, flushed, getCookie, openPage, openPhone, pairCaller, restart, sleep, startCall, startServer, until } from './helpers.js';

const GB = 1e9;
const near = value => assert.ok(Math.abs(value - Date.now()) < 5000, `${value} is not about now`);
const newCode = async page => (await page.ask('device.code')).code;

// What the relay looks for: the client sends the SHA-224 of its secret as hex digits.
const hashOf = secret => createHash('sha256').update(createHash('sha224').update(secret).digest('hex')).digest('hex');

function stored({ env }, query) {
  const db = new DatabaseSync(path.join(env.STATE_DIRECTORY, 'sms.db'), { readOnly: true });
  const rows = db.prepare(query).all().map(row => ({ ...row }));
  db.close();
  return rows;
}

test('without SHARE_SOCKET nobody can share, and no message says anything about it', async t => {
  const server = await startServer(t), page = await openPage(server);
  assert.equal((await page.next('hello')).share, null);
  const app = await pairApp(server, page, { share: SHARE }), device = app.device.id;
  assert.equal(app.device.share, null);
  assert.ok(!('share' in await app.sync()));
  page.inbox = [];
  for (const [type, body] of [['share.add', { name: 'Mac' }], ['share.set', { paused: true }], ['share.test'], ['share.remove', { id: 1 }]]) page.send(type, { device, ...body });
  await flushed(page);
  assert.deepEqual(page.inbox, []);
  assert.deepEqual(stored(server, 'SELECT share_on, share_paused, share_open, share_seq FROM device'), [{ share_on: null, share_paused: 0, share_open: 0, share_seq: 0 }]);
  assert.ok(!server.out.includes('中转'));
});

test('without it for a while, and then everything is still there', async t => {
  const { relay, server, page, app, id } = await openShared(t), { id: client } = await addClient(page, id), { SHARE_SOCKET } = server.env;
  page.send('share.set', { device: id, day: 3 * GB });
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 1000, up: 0, twice: 0 }] });
  const before = await relay.phone(id, ({ left, seq }) => left > 2 * GB && seq);
  delete server.env.SHARE_SOCKET;
  await restart(server);
  assert.ok(!('share' in await app.sync()));
  const { devices: [device], share } = await (await openPage(server)).next('hello');
  assert.deepEqual([device.share, share], [null, null]);
  Object.assign(server.env, { SHARE_SOCKET });
  relay.lists = [];
  await restart(server);
  await app.sync();
  assert.deepEqual(await relay.phone(id, ({ state }) => state !== 'unknown'), before);
});

test('only an app that is too old counts as that, and not one that was last here before this server offered it', async t => {
  const relay = await Relay.start(t), server = await startServer(t), before = await openPage(server), apps = [];
  await before.next('hello');
  for (const version of ['', '3.2', '3.3', '3.4', '3.10']) apps.push(await pairApp(server, before, { version, share: { ...SHARE, on: false } }));
  Object.assign(server.env, relay.env);
  await restart(server);
  const page = await openPage(server), { devices } = await page.next('hello');
  assert.deepEqual(devices.map(({ version, share }) => [version, share.on]), [['', null], ['3.2', null], ['3.3', false], ['3.4', false], ['3.10', false]]);

  const [, old, , app] = apps, why = async ({ device: { id: device } }) => {
    page.send('share.test', { device });
    return (await page.next('share.tested')).why;
  };
  assert.deepEqual([await why(old), await why(app)], ['old', 'off']);
  page.send('share.add', { device: old.device.id, name: 'Mac' });
  assert.equal((await page.next('share.rejected')).reason, 'old');
  await addClient(page, app.device.id);

  app.phone.share.on = true;
  assert.ok((await app.sync()).share.added);
  await shown(page, app.device.id, ({ on }) => on);
  await relay.phone(app.device.id);
});

test('where a client connects to', async t => {
  const offer = PUBLIC_ORIGIN => createSharing(loadConfig(fakeEnv({ PUBLIC_ORIGIN }).env), openStore(':memory:').of(1), {}, {}).offer;
  assert.deepEqual(offer('https://203.0.113.10'), { host: '203.0.113.10', port: 443 });
  assert.deepEqual(offer('https://example.com:8443'), { host: 'example.com', port: 8443 });
  assert.deepEqual(offer('https://[2001:db8::1]'), { host: '2001:db8::1', port: 443 });
  const { server } = await openShared(t);
  assert.deepEqual((await (await openPage(server)).next('hello')).share, { host: 'bridge.test', port: 443 });
});

test('what the page shows is what the phone has last said', async t => {
  const { relay, page, app, id, share, server } = await openShared(t);
  const first = {
    on: true, roaming: false, paused: false, state: 'idle', why: null, address: '', wifi: '', via: null, sim: null, udp: true,
    day: 2 * GB, month: 20 * GB, usedDay: 0, usedMonth: 0, failed: null, clients: [], chooses: false, choice: null,
  };
  assert.deepEqual(app.device.share, first);
  const said = { roaming: true, state: 'ready', address: '198.51.100.7', sim: 2 };
  Object.assign(share, said);
  assert.deepEqual((await app.sync()).share, {}, 'by that the app knows that this server offers it');
  assert.deepEqual(await shown(page, id, ({ state }) => state === 'ready'), { ...first, ...said });
  Object.assign(share, { state: 'failed', why: 'no_signal', address: '' });
  await app.sync();
  assert.equal((await shown(page, id, ({ state }) => state === 'failed')).why, 'no_signal');

  const inList = await relay.phone(id, ({ state }) => state === 'failed');
  assert.deepEqual(inList, { id, key: null, open: 0, state: 'failed', why: 'no_signal', online: true, udp: true, left: 2 * GB, seq: 0, clients: [] });
  delete share.udp; // 3.3
  await app.sync();
  await shown(page, id, ({ udp }) => udp === false);
  await relay.phone(id, ({ udp }) => udp === false);
  share.on = false;
  await app.sync();
  assert.equal((await shown(page, id, ({ on }) => !on)).on, false);
  await relay.list(({ phones }) => !phones.length);
  share.on = true;
  await app.sync();
  await relay.phone(id);

  await restart(server);
  const again = await openPage(server), { devices: [device] } = await again.next('hello');
  assert.deepEqual(device.share, { ...first, state: 'unknown', udp: null }, 'only the switch is stored');
});

test('an app from before 3.3 gets no answer about it', async t => {
  const { relay, page, app, id, share } = await openShared(t);
  const old = await pairApp(app.server, page);
  assert.equal(old.device.share.on, null);
  assert.ok(!('share' in await old.sync()));
  page.send('share.add', { device: old.device.id, name: 'Mac' });
  assert.deepEqual(await page.next('share.rejected'), { type: 'share.rejected', device: old.device.id, reason: 'old' });

  await addClient(page, id);
  assert.ok((await app.sync()).share.added);
  delete app.phone.share; // the owner has gone back to an older one
  assert.ok(!('share' in await app.sync()));
  const { on, state, clients } = await shown(page, id, share => share.on === null);
  assert.deepEqual([on, state, clients.length], [null, 'unknown', 1]);
  await relay.list(({ phones }) => !phones.length);
  app.phone.share = share;
  assert.ok((await app.sync()).share.added);
  await relay.phone(id);
});

test('what is no use in what an app says', async t => {
  const { server, page, app, id } = await openShared(t);
  const seen = async share => {
    app.phone.share = share;
    page.inbox = [];
    assert.equal((await app.sync()).status, 200);
    const fresh = await openPage(server), { devices } = await fresh.next('hello');
    return devices.find(device => device.id === id).share;
  };
  for (const wrong of [null, 5, 'on', true]) assert.equal((await seen(wrong)).on, null);
  for (const wrong of [[], {}, { on: 1 }, { on: 'true' }]) assert.equal((await seen(wrong)).on, false);
  const odd = { toString: 5 };
  for (const wrong of ['x', 'READY', 5, null, odd, ['ready'], '__proto__', undefined]) {
    const { on, roaming, state, why, address, sim, udp } = await seen({ on: true, roaming: wrong, state: wrong, why: wrong, opened: wrong, told: wrong, address: wrong, sim: wrong, udp: wrong });
    assert.deepEqual([on, roaming, state, why, address, sim, udp], [true, false, 'idle', null, '', wrong === 5 ? 5 : null, false]);
  }
  for (const wrong of ['x y', 'x'.repeat(31), 5, odd]) assert.deepEqual((({ state, why }) => [state, why])(await seen({ on: true, state: 'failed', why: wrong })), ['failed', null]);
  assert.equal((await seen({ on: true, state: 'ready', why: 'no_signal' })).why, null);
  for (const wrong of [-1, 1.5, 1e300, Number.MAX_SAFE_INTEGER]) assert.equal((await seen({ on: true, opened: wrong, told: wrong })).on, true);
  assert.equal(server.err, '');
});

// ---- the clients

test('adding a client: every page hears of it, and then the one that has asked gets the secret', async t => {
  const { relay, server, page, id } = await openShared(t), second = await openPage(server);
  page.send('share.add', { device: id, name: ' 机密的\n名字\u3000' });
  await until(() => page.got('share.added').length, 'the secret');
  const at = page.inbox.findIndex(({ type }) => type === 'share.added'), { secret, ...added } = page.inbox[at];
  const { share: { clients: [client, ...none] } } = page.inbox.slice(0, at).findLast(({ type }) => type === 'devices').devices[0];
  assert.deepEqual(added, { type: 'share.added', device: id, id: client.id, name: '机密的名字' });
  assert.match(secret, /^[\w-]{43}$/);
  near(client.made);
  assert.deepEqual([{ ...client, made: 0 }, none], [{ id: client.id, name: '机密的名字', made: 0, used: null, usedDay: 0, usedMonth: 0 }, []]);
  assert.deepEqual((await relay.phone(id, ({ clients }) => clients.length)).clients, [{ id: client.id, hash: hashOf(secret) }]);

  assert.deepEqual((await shown(second, id, ({ clients }) => clients.length)).clients, [client]);
  assert.deepEqual(second.got('share.added'), []);
  // What the client sends would do in place of its secret.
  const sent = createHash('sha224').update(secret).digest('hex'), files = readdirSync(server.env.STATE_DIRECTORY);
  for (const file of files) for (const one of [secret, sent]) assert.ok(!readFileSync(path.join(server.env.STATE_DIRECTORY, file)).includes(one), file);
  for (const one of [secret, sent, '机密']) assert.ok(![server.out, server.err, JSON.stringify(relay.lists)].join('').includes(one));
});

test('a client cannot be added to every phone', async t => {
  const { page, app, id } = await openShared(t, { env: { LIMITS: '{"shareClients":2}' } });
  const reason = async device => {
    page.send('share.add', { device, name: 'Mac' });
    return (await page.next('share.rejected')).reason;
  };
  const clients = [await addClient(page, id), await addClient(page, id)];
  assert.equal(await reason(id), 'full');
  page.send('share.remove', { id: clients[1].id });
  const next = await addClient(page, id);
  assert.ok(next.id > clients[1].id, 'the id of the one before is not used again');
  assert.equal(await reason('nobody'), 'gone');
  page.send('device.remove', { id });
  assert.equal(await reason(id), 'gone');
  assert.equal((await app.sync()).status, 401);
});

test('messages of a page that are no use', async t => {
  const { relay, server, page, id } = await openShared(t);
  page.inbox = [];
  for (const name of ['', '   ', 'x'.repeat(31), 5, null, undefined]) page.send('share.add', { device: id, name });
  for (const device of [5, null, undefined, [id]]) for (const type of ['share.add', 'share.set', 'share.test']) page.send(type, { device, name: 'Mac', paused: true });
  for (const wrong of ['1', null, undefined, 1.5]) page.send('share.remove', { id: wrong });
  for (const wrong of [10e6 - 1, 1e15 + 1, -1, 0, 20e6 + 0.5, '20000000', null]) for (const what of ['day', 'month']) page.send('share.set', { device: id, [what]: wrong });
  for (const wrong of [0, 1, 'true', null]) page.send('share.set', { device: id, paused: wrong });
  const lists = relay.lists.length;
  page.send('share.remove', { id: 99 });
  page.send('share.set', { device: 'nobody', paused: true });
  page.send('share.set', { device: id });
  await flushed(page);
  assert.deepEqual([page.inbox, relay.lists.length, page.ws.readyState, server.err], [[], lists, 1, '']);
});

test('the phone hears of a new client at once, and with every answer until it has told its owner', async t => {
  const { page, app, id, share } = await openShared(t), held = app.sync({ wait: 20 });
  await flushed(page);
  const first = await addClient(page, id, '第一个'), one = { id: first.id, name: '第一个' };
  assert.deepEqual((await held).share, { added: [one] });
  assert.deepEqual((await app.sync()).share, { added: [one] }, 'the answer can have got lost');
  const quiet = app.sync({ wait: 0.3 }), began = performance.now();
  assert.deepEqual((await quiet).share, { added: [one] });
  assert.ok(performance.now() - began > 250, 'but it is woken for it only once: an app that never says that it has told anybody would ask again and again');

  const next = app.sync({ wait: 20 });
  await flushed(page);
  const second = await addClient(page, id, '第二个'), two = { id: second.id, name: '第二个' };
  assert.deepEqual((await next).share, { added: [one, two] });
  share.told = first.id;
  assert.deepEqual((await app.sync()).share, { added: [two] });
  page.send('share.remove', { id: second.id });
  await flushed(page);
  assert.deepEqual((await app.sync()).share, {});
  const third = await addClient(page, id);
  share.told = second.id; // it is gone, and that does not matter
  assert.deepEqual((await app.sync()).share.added.map(client => client.id), [third.id]);
  share.told = third.id;
  assert.deepEqual((await app.sync()).share, {});
});

test('the phone also hears of a new client after an older copy of the database has been put back', async t => {
  const { server, page, app, id, share } = await openShared(t), file = path.join(server.env.STATE_DIRECTORY, 'sms.db'), copy = `${file}.older`;
  const db = new DatabaseSync(file);
  db.exec(`VACUUM INTO '${copy}'`);
  db.close();
  share.told = (await addClient(page, id)).id;
  assert.deepEqual((await app.sync()).share, {});
  server.child.kill();
  await server.exit;
  for (const end of ['-wal', '-shm']) rmSync(file + end, { force: true });
  renameSync(copy, file);
  await restart(server);
  const again = await openPage(server), { id: client } = await addClient(again, id);
  assert.ok(client > share.told, `${client} ${share.told}`);
  assert.deepEqual((await app.sync()).share, { added: [{ id: client, name: 'Mac' }] });
});

test('a client that is removed is out of the list at once, and what it has used still counts', async t => {
  const { relay, page, id } = await openShared(t);
  const [first, second] = [await addClient(page, id), await addClient(page, id)];
  const report = (seq, client, down) => relay.send('usage', { phone: id, seq, clients: [{ id: client, down, up: 0, twice: 0 }] });
  report(1, first.id, 1000);
  await relay.next('stored');
  relay.send('failed', { phone: id, client: first.id, why: 'slow' });
  await shown(page, id, ({ failed }) => failed);
  page.send('share.remove', { id: first.id });
  assert.deepEqual((await relay.phone(id, ({ clients }) => clients.length === 1)).clients.map(one => one.id), [second.id]);
  report(2, first.id, 500); // what had not been reported when it was closed
  await relay.next('stored');
  const { usedDay, clients, failed } = await shown(page, id, ({ usedDay }) => usedDay === 1500);
  assert.deepEqual([usedDay, clients.map(one => [one.id, one.usedDay]), failed], [1500, [[second.id, 0]], null]);
  assert.equal((await relay.phone(id, ({ seq }) => seq === 2)).left, 2 * GB - 1500);
});

// ---- what may be used, and what has been

test('the limits, and pausing it on the page', async t => {
  const { relay, server, page, app, id, share } = await openShared(t), second = await openPage(server);
  const { id: client } = await addClient(page, id);
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 15e6, up: 4e6, twice: 1e6 }] }); // 20 MB
  const left = async right => (await relay.phone(id, right)).left;
  assert.equal(await left(({ seq }) => seq === 1), 2 * GB - 20e6);
  const set = async (fields, right) => {
    page.send('share.set', { device: id, ...fields });
    const { day, month, paused } = await shown(second, id, right);
    return { day, month, paused };
  };
  assert.deepEqual(await set({ day: 1e15 }, ({ day }) => day === 1e15), { day: 1e15, month: 20 * GB, paused: false });
  assert.equal(await left(({ left }) => left > 2 * GB), 20 * GB - 20e6, 'of the two the lesser');
  assert.deepEqual(await set({ month: 25e6 }, ({ month }) => month === 25e6), { day: 1e15, month: 25e6, paused: false });
  assert.equal(await left(({ left }) => left < GB), 5e6);
  await set({ day: 10e6 }, ({ day }) => day === 10e6);
  assert.equal(await left(({ left }) => left < 5e6), 0, 'never less');

  assert.deepEqual(await set({ paused: true, day: 1e15, month: 1e15 }, ({ paused }) => paused), { day: 1e15, month: 1e15, paused: true });
  await relay.list(({ phones }) => !phones.length);
  relay.send('usage', { phone: id, seq: 2, clients: [{ id: client, down: 1e6, up: 0, twice: 0 }] }); // from before the relay has heard of it
  await relay.next('stored');
  await shown(page, id, ({ usedDay }) => usedDay === 21e6);
  share.state = 'ready';
  await app.sync();
  assert.deepEqual((await shown(page, id, ({ state }) => state === 'ready')).paused, true, 'the phone has nothing to do with it');
  await restart(server);
  const { devices: [device] } = await (await openPage(server)).next('hello');
  assert.deepEqual([device.share.paused, device.share.day, device.share.usedMonth], [true, 1e15, 21e6]);
});

test('each report of what has been used counts once', async t => {
  const { relay, server, page, app, id } = await openShared(t), other = await pairApp(server, page, { share: SHARE });
  const { id: client } = await addClient(page, id), { id: elsewhere } = await addClient(page, other.device.id);
  const report = async (seq, clients, phone = id) => {
    relay.send('usage', { phone, seq, clients });
    assert.deepEqual(await relay.next('stored'), { type: 'stored', phone, seq });
  };
  const left = async seq => (await relay.phone(id, phone => phone.seq === seq)).left;
  await report(1, [{ id: client, down: 100, up: 20, twice: 3 }]);
  assert.equal(await left(1), 2 * GB - 123);
  await report(1, [{ id: client, down: 100, up: 20, twice: 3 }]); // its answer has got lost
  await report(2, [{ id: 99, down: 7, up: 7, twice: 7 }, { id: elsewhere, down: 7, up: 7, twice: 7 }, { id: client, down: 1000, up: 0, twice: 0 }]);
  assert.equal(await left(2), 2 * GB - 1123, 'who is not one of this phone does not count');

  // What it has heard is on the disk, whatever happens then.
  relay.lists = [];
  await restart(server, 'SIGKILL');
  assert.equal(await left(2), 2 * GB - 1123);
  assert.equal((await relay.phone(id)).state, 'unknown');
  await report(2, [{ id: client, down: 1000, up: 0, twice: 0 }]);
  await report(1, [{ id: client, down: 100, up: 20, twice: 3 }]);
  await report(7, [{ id: client, down: 1, up: 0, twice: 0 }]); // some have got lost for good
  assert.equal(await left(7), 2 * GB - 1124);
  await report(1, [{ id: client, down: 1, up: 1, twice: 1 }], 'nobody'); // or it would tell that for ever

  const fresh = await openPage(server), { devices } = await fresh.next('hello');
  const { usedDay, usedMonth, clients: [{ used, ...rest }] } = devices.find(device => device.id === id).share;
  near(used);
  assert.deepEqual([usedDay, usedMonth, rest.usedDay, rest.usedMonth], [1124, 1124, 1124, 1124]);
  assert.deepEqual(devices.find(device => device.id === other.device.id).share.clients.map(one => [one.used, one.usedDay]), [[null, 0]]);
  assert.deepEqual(stored(server, 'SELECT client, down, up, twice FROM share_usage'), [{ client, down: 1101, up: 20, twice: 3 }]);
  assert.equal((await app.sync()).status, 200);
});

test('a report that cannot be stored is not confirmed, and nothing of it counts until it comes again', async t => {
  const { relay, server, page, id } = await openShared(t), { id: client } = await addClient(page, id);
  const report = () => relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 1000, up: 0, twice: 0 }] });
  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  db.exec("CREATE TRIGGER broken BEFORE UPDATE OF share_seq ON device BEGIN SELECT RAISE(ABORT, 'x'); END"); // the last thing of all goes wrong
  report();
  await until(() => server.err, 'the error');
  db.exec('DROP TRIGGER broken');
  db.close();
  report();
  assert.equal((await relay.next('stored')).seq, 1);
  assert.deepEqual([(await relay.phone(id, ({ seq }) => seq)).left, relay.inbox], [2 * GB - 1000, []]);
});

test('however much the relay says has been used, the page can be opened', async t => {
  const { relay, server, page, id } = await openShared(t);
  const ids = [await addClient(page, id), await addClient(page, id)].map(one => one.id);
  for (let seq = 1; seq <= 12; seq++) relay.send('usage', { phone: id, seq, clients: ids.map(id => ({ id, down: 1e15, up: 1e15, twice: 1e15 })) });
  assert.equal((await relay.phone(id, ({ seq }) => seq === 12)).left, 0);
  const { devices: [{ share }] } = await (await openPage(server)).next('hello');
  assert.ok(share.usedDay > 7e16);
  assert.equal(server.err, '');
});

// The zone in which midnight is so many seconds away.
function zone(seconds) {
  const ahead = ((-seconds - Math.floor(Date.now() / 1000)) % 86400 + 86400) % 86400;
  return `XXX-${[ahead / 3600, ahead / 60 % 60, ahead % 60].map(part => String(Math.floor(part)).padStart(2, '0')).join(':')}`;
}

test('at midnight the day begins anew, without anything else that has to happen', async t => {
  const { relay, page, id } = await openShared(t, { timers: { sweep: 20 }, env: { TZ: zone(4) } });
  const { id: client } = await addClient(page, id);
  page.send('share.set', { device: id, day: 10e6, month: 1e15 });
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 10e6, up: 0, twice: 0 }] });
  await relay.phone(id, ({ left }) => left === 0);
  assert.equal((await shown(page, id, ({ usedDay }) => usedDay === 10e6)).clients[0].usedDay, 10e6);
  await sleep(500); // the looking is not what does it
  assert.equal((await relay.phone(id)).left, 0);
  assert.equal((await relay.phone(id, ({ left }) => left)).left, 10e6);
  const { usedDay, clients } = await shown(page, id, ({ usedDay }) => !usedDay);
  assert.deepEqual([usedDay, clients[0].usedDay], [0, 0]);
});

test('days and months by the clock of the server, and none for longer than 400 days', () => {
  const { db, of } = openStore(':memory:'), { q } = of(1);
  q.pair.run('a', 'p', new Uint8Array(32), 1);
  const client = q.addClient.get('a', 'Mac', 'hash', 1).id;
  const put = (client, day, down) => db.exec(`INSERT INTO share_usage (device_id, client, day, down, up, twice) VALUES ('a', ${client}, date('now', 'localtime', ${day}), ${down}, 0, 0)`);
  // Each for another client, because the first two can be the same day.
  put(client, "'+0 days'", 1);
  put(101, "'start of month'", 10);
  put(102, "'start of month', '-1 day'", 100);
  put(103, "'+1 day'", 1000); // the clock has been wrong
  put(104, "'-400 days'", 10000);
  put(105, "'-401 days'", 100000);
  const isFirst = db.prepare("SELECT date('now', 'localtime') = date('now', 'localtime', 'start of month') AS yes").get().yes === 1;
  const used = (({ usedDay, usedMonth }) => [usedDay, usedMonth])(q.sharing.get('a'));
  assert.deepEqual(used, [isFirst ? 11 : 1, 11]);
  assert.deepEqual(q.clients.all('a').map(({ usedDay, usedMonth }) => [usedDay, usedMonth]), [[1, 1]]);
  assert.equal(q.forgetUsage.run().changes, 1);
  assert.deepEqual(db.prepare('SELECT client FROM share_usage ORDER BY client').all().map(row => row.client), [client, 101, 102, 103, 104]);
});

test('what the relay says of a phone gets to the page, and not every time', async t => {
  const { relay, server, page, id } = await openShared(t, { timers: { shareNews: 100 } }), { id: client } = await addClient(page, id);
  page.inbox = [];
  for (let n = 0; n < 200; n++) relay.send('failed', { phone: id, client, why: 'no_site' });
  relay.send('failed', { phone: id, client, why: 'offline' });
  relay.send('failed', { phone: id, client: 99, why: 'slow' });
  relay.send('failed', { phone: 'nobody', client, why: 'slow' });
  relay.send('from', { phone: id, address: '203.0.113.7', via: 'wifi' });
  const { failed: { at, ...failed }, wifi, via } = await shown(page, id, ({ wifi }) => wifi);
  near(at);
  assert.deepEqual([failed, wifi, via], [{ client, why: 'offline' }, '203.0.113.7', 'wifi']);
  relay.send('from', { phone: id, address: '2001:db8::7', via: 'mobile' });
  assert.equal((await shown(page, id, ({ via }) => via === 'mobile')).wifi, '2001:db8::7');
  assert.ok(page.got('devices').length < 6, `${page.got('devices').length} of 203`);
  assert.ok(!server.out.includes('203.0.113.7'));
});

// ---- the link

test('somebody is in a call from the moment a page starts or takes one until it is over', async t => {
  const { relay, server, page } = await openShared(t, { timers: { hangup: 50 } });
  const phone = await openPhone(server), user = await addUser(server, page);
  const calls = value => relay.list(({ calls }) => calls === value, `calls: ${value}`);
  const end = (callId, reason) => phone.send('call.state', { callId, state: 'ended', reason });
  await calls(false);
  await page.next('phones');
  const { callId } = await startCall(page, phone);
  await calls(true);
  end(callId, 'no_answer');
  await calls(false);

  const ring = letter => phone.send('call.incoming', { callId: letter.repeat(32), number: '01055501234', at: Date.now() });
  ring('a');
  await page.next('call.incoming');
  await flushed(phone);
  assert.equal(relay.lists.at(-1).calls, false, 'as long as it rings nobody speaks');
  page.send('call.answer', { callId: 'a'.repeat(32) });
  await calls(true);
  page.send('call.hangup', { callId: 'a'.repeat(32) }); // and the phone does not confirm it
  await calls(false);

  // One of somebody else counts as well.
  user.page = await openPage(user);
  user.token = await pairCaller(user, user.page, 'daemon-2');
  const other = await openPhone(user, { id: 'daemon-2' });
  await user.page.next('phones');
  await startCall(user.page, other, { mode: 'test' });
  await calls(true);
  const { length } = relay.lists;
  await (await openPage(server)).next('hello');
  assert.equal(relay.lists.length, length, 'a page that is opened is no news for the relay');
});

test('the relay comes later, goes, and comes again', async t => {
  const relay = new Relay(t), server = await startServer(t, { shareRetry: 20 }, relay.env), page = await openPage(server);
  const lines = () => server.out.split('\n').filter(line => line.includes('中转'));
  await sleep(200);
  assert.deepEqual(lines(), ['连不上中转程序 ENOENT，会一直再试'], 'that is said once');
  const app = await pairApp(server, page, { share: SHARE });
  assert.ok((await app.sync()).share, 'SMS and everything else go on');
  await relay.listen();
  assert.equal((await relay.phone(app.device.id)).state, 'idle');
  assert.deepEqual([relay.first, relay.connections, lines().length, lines()[1]], ['list', 1, 2, '中转程序已连接']);

  for (let n = 2; n < 5; n++) {
    relay.stop();
    await until(() => lines().length === 2 * n - 1, 'the end');
    if (n === 3) await addClient(page, app.device.id); // the relay hears of it when it is back
    relay.lists = [];
    await relay.listen();
    assert.equal((await relay.phone(app.device.id)).clients.length, n < 3 ? 0 : 1);
    assert.deepEqual([relay.first, relay.connections, lines().slice(-2)], ['list', n, ['中转程序断线', '中转程序已连接']]);
  }
});

test('it is tried again after 0.5, 1, 2 and then every 5 seconds', async t => {
  const relay = new Relay(t), unit = 50, times = [];
  relay.server = createServer(socket => {
    times.push(performance.now());
    if (times.length < 6) socket.destroy(); // that is no relay yet
    else socket.on('error', () => {}).resume().end('{"type":"wanted","phones":[]}\n');
  });
  await once(relay.server.listen(relay.env.SHARE_SOCKET), 'listening');
  await startServer(t, { shareRetry: unit }, relay.env);
  await until(() => times.length === 7, 'seven tries');
  const pauses = times.slice(1).map((at, n) => (at - times[n]) / unit);
  for (const [n, wanted] of [1, 2, 4, 10, 10, 1].entries()) assert.ok(pauses[n] > wanted * 0.95 && pauses[n] < wanted + 5, `${pauses}`);
});

test('lines of the relay that are no use', async t => {
  const { relay, server, page, app, id } = await openShared(t, { timers: { shareRetry: 20 } }), { id: client } = await addClient(page, id);
  const good = { id: client, down: 1, up: 1, twice: 1 }, before = JSON.stringify(relay.lists.at(-1));
  for (const text of ['', 'x', '[]', 'null', '5', '"wanted"', '{', '{}', '{"type":"__proto__"}', '{"type":"toString"}', '{"type":["wanted"]}']) relay.raw(`${text}\n`);
  for (const phones of [undefined, null, {}, 'x', [null], [{}], [{ id: 5, over: null }], [{ id }], [{ id, over: '5' }], [{ id, over: -1 }], [{ id, over: 1e300 }]]) relay.send('wanted', { phones });
  for (const wrong of [{ phone: 5 }, { seq: '1' }, { seq: -1 }, { seq: 1.5 }, { seq: 2e15 }, { clients: null }, { clients: [null] }, { clients: [5] }, { clients: [good, { ...good, down: -1 }] },
    { clients: [{ ...good, up: '1' }] }, { clients: [{ ...good, twice: 1e16 }] }, { clients: [{ ...good, id: null }] }]) relay.send('usage', { phone: id, seq: 1, clients: [good], ...wrong });
  for (const wrong of [{ phone: null }, { client: '1' }, { why: 'x y' }, { why: 5 }, { why: undefined }]) relay.send('failed', { phone: id, client, why: 'slow', ...wrong });
  for (const wrong of [{ phone: {} }, { address: 'somewhere' }, { address: 5 }, { address: `fe80::1%${'x'.repeat(50)}` }, { via: 'x' }, { via: undefined }]) relay.send('from', { phone: id, address: '203.0.113.7', via: 'wifi', ...wrong });
  relay.send('usage', { phone: id, seq: 1, clients: [good] }); // to know when all of this has been read
  await relay.next('stored');
  const { failed, wifi } = await shown(page, id, ({ usedDay }) => usedDay === 3);
  assert.deepEqual([failed, wifi, relay.inbox], [null, '', []]);
  assert.equal(JSON.stringify(relay.lists.at(-1)), before.replace('"left":2000000000,"seq":0', '"left":1999999997,"seq":1'));
  assert.deepEqual([server.out.split('忽略了中转程序发来的一条无法识别的消息').length - 1, relay.connections, server.err], [45, 1, '']);

  const line = JSON.stringify({ type: 'from', phone: id, address: '203.0.113.7', via: 'wifi' });
  relay.raw(`${line.slice(0, 20)}`);
  await sleep(20);
  relay.raw(`${line.slice(20)}${' '.repeat(64 * 1024 - line.length)}\n`);
  assert.equal((await shown(page, id, ({ wifi }) => wifi)).wifi, '203.0.113.7', 'a line can come in pieces, and have 64 KB');
  for (const end of ['', '\n']) {
    const { connections } = relay;
    relay.raw(`${line}${' '.repeat(64 * 1024 + 1 - line.length)}${end}`);
    await until(() => relay.connections > connections, 'another connection');
    await relay.phone(id);
  }
  assert.equal(server.out.split('中转程序发来的一行太长，断开连接').length, 3);
  assert.equal((await app.sync()).status, 200);
});

for (const type of ['failed', 'nonsense']) test(`a relay that keeps the server busy with "${type}" is cut off, and may come again`, async t => {
  const { relay, server, page, app, id } = await openShared(t, { timers: { shareRetry: 20 }, env: { LIMITS: '{"work":150}' } }), { id: client } = await addClient(page, id);
  const lines = `${JSON.stringify({ type, phone: id, client, why: 'slow' })}\n`.repeat(500);
  const timer = setInterval(() => relay.socket.writable && relay.socket.writableLength < 1e6 && relay.raw(lines), 1);
  await until(() => relay.connections > 2, 'the end of two connections').finally(() => clearInterval(timer));
  assert.ok(server.out.includes('中转程序占用服务器太久，断开连接'));
  assert.equal((await app.sync()).status, 200);
});

test('a relay that takes nothing is cut off before it fills the memory', async t => {
  const { relay, server, page, id } = await openShared(t, { timers: { shareRetry: 20 }, env: { LIMITS: '{"work":1000000}' } }), { socket } = relay;
  for (let n = 0; n < 20; n++) await addClient(page, id); // so that there is something in each list
  socket.pause();
  for (let seq = 1; seq <= 2000; seq++) relay.send('usage', { phone: id, seq, clients: [] });
  await until(() => relay.connections === 2, 'another connection');
  assert.ok(server.out.includes('中转程序断线'));
  const { seq, clients } = await relay.phone(id, ({ seq }) => seq);
  assert.ok(seq > 500, `${seq}: not at once`);
  assert.equal(clients.length, 20);
  socket.destroy();
});

// ---- who it belongs to

// The admin and somebody else, each with a page and a phone that shares.
async function openTwo(t, options) {
  const { relay, server, ...rest } = await openShared(t, options), admin = Object.assign(as(server, server.cookie), rest);
  const user = await addUser(server, admin.page);
  user.page = await openPage(user);
  await user.page.next('hello');
  user.app = await pairApp(server, user.page, { share: { ...SHARE } });
  user.id2 = user.app.device.id;
  return { relay, server, admin, user };
}

test('nobody reaches what belongs to another user', async t => {
  const { relay, admin, user } = await openTwo(t), { id: client } = await addClient(admin.page, admin.id), { id: own } = await addClient(user.page, user.id2);
  assert.deepEqual((await relay.list(({ phones }) => phones.every(({ clients }) => clients.length))).phones.map(({ id, clients }) => [id, clients.map(one => one.id)]), [[admin.id, [client]], [user.id2, [own]]]);
  await flushed(admin.page);
  const before = JSON.stringify(relay.lists.at(-1));
  for (const one of [admin, user]) one.page.inbox = [];
  const { page } = user;
  page.send('share.add', { device: admin.id, name: 'Mac' });
  assert.equal((await page.next('share.rejected')).reason, 'gone');
  page.send('share.set', { device: admin.id, paused: true, day: 1e15 });
  page.send('share.remove', { id: client });
  page.send('share.test', { device: admin.id });
  assert.deepEqual(await page.next('share.tested'), { type: 'share.tested', device: admin.id, why: 'offline', address: '', wifi: '', via: null });
  relay.send('usage', { phone: user.id2, seq: 1, clients: [{ id: client, down: 5, up: 5, twice: 5 }] });
  await relay.next('stored');
  relay.send('failed', { phone: user.id2, client, why: 'slow' });
  relay.send('failed', { phone: user.id2, client: own, why: 'slow' });
  await shown(page, user.id2, ({ failed }) => failed?.client === own);
  await flushed(admin.page);
  assert.deepEqual([admin.page.inbox, page.got('devices').length], [[], 1]);
  assert.equal(JSON.stringify(relay.lists.at(-1)), before.replace(`"seq":0,"clients":[{"id":${own}`, `"seq":1,"clients":[{"id":${own}`));
});

test('whoever is locked out has their phones paused', async t => {
  const { relay, server, admin, user } = await openTwo(t);
  await addClient(user.page, user.id2);
  const held = user.app.sync({ wait: 20 });
  await flushed(user.page);
  admin.page.send('user.lock', { id: user.id });
  await relay.list(({ phones }) => phones.map(({ id }) => id).join() === admin.id);
  admin.page.send('user.ticket', { id: user.id });
  const page = await openPage(as(server, await getCookie(server, (await admin.page.next('user.ticket')).ticket)));
  const { devices: [device] } = await page.next('hello');
  assert.deepEqual([device.share.paused, device.share.clients.length, device.online], [true, 1, true]);
  page.send('share.set', { device: user.id2, paused: false });
  assert.equal((await relay.phone(user.id2)).clients.length, 1, 'that is up to them');
  held.gone();
});

test('a phone that is only paired once more keeps everything', async t => {
  const { relay, server, page, app, id, share } = await openShared(t), { id: client } = await addClient(page, id);
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 1000, up: 0, twice: 0 }] });
  const before = await relay.phone(id, ({ seq }) => seq);
  const again = new App(server, { phoneId: app.phoneId, share });
  await again.pair(await newCode(page));
  assert.deepEqual((await again.sync()).share.added.map(({ id }) => id), [client]);
  assert.equal((await app.sync()).status, 401);
  assert.deepEqual(relay.lists.at(-1).phones, [before]);
});

test('a phone that has been removed can come back, and its clients do not', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { shareGap: 50 } }), { id: client } = await addClient(page, id);
  page.send('share.set', { device: id, day: 10e6, month: 10e6 });
  relay.send('usage', { phone: id, seq: 4, clients: [{ id: client, down: 10e6, up: 0, twice: 0 }] });
  await relay.phone(id, ({ left }) => !left);
  page.send('share.set', { device: id, day: 20e6, month: 20e6 });
  relay.wanted([id, 0]);
  const { open } = (await app.sync({ wait: 20 })).share;
  page.send('device.remove', { id });
  await relay.list(({ phones }) => !phones.length);
  const gone = await until(() => page.got('devices').at(-1).devices.find(device => device.id === id && !device.paired), 'the end');
  assert.equal(gone.share, null);
  assert.deepEqual(stored(server, 'SELECT (SELECT count(*) FROM share_client) AS clients, (SELECT count(*) FROM share_usage) AS usage'), [{ clients: 0, usage: 0 }]);
  relay.send('usage', { phone: id, seq: 5, clients: [{ id: client, down: 5, up: 5, twice: 5 }] });
  assert.equal((await relay.next('stored')).seq, 4);
  assert.equal((await relay.next('stored')).seq, 5, 'or it would tell that for ever');

  const back = new App(server, { phoneId: app.phoneId, share });
  await back.pair(await newCode(page));
  const again = await relay.phone(id);
  assert.deepEqual({ ...again, open: 0 }, { id, key: null, open: 0, state: 'starting', why: null, online: true, udp: true, left: 2 * GB, seq: 4, clients: [] });
  const { paused, day, usedDay, clients, failed } = await shown(page, id, () => true);
  assert.deepEqual([paused, day, usedDay, clients, failed], [false, 2 * GB, 0, [], null]);
  relay.wanted([id, null]); // the key of the last number has gone as well
  const next = (await back.sync({ wait: 20 })).share;
  assert.ok(next.open > open, `${next.open} ${open}`);
  assert.ok((await addClient(page, id)).id > client);
});

test('a phone that goes over to another user takes nothing of it along', async t => {
  const { relay, server, admin, user } = await openTwo(t), { secret } = await addClient(admin.page, admin.id);
  await relay.list(({ phones }) => JSON.stringify(phones).includes(hashOf(secret)));
  const app = new App(server, { phoneId: admin.app.phoneId, share: { ...SHARE } });
  await app.pair(await newCode(user.page));
  const { phones } = await relay.list(({ phones }) => phones.length === 2 && phones.every(({ id }) => id !== admin.id));
  assert.ok(!JSON.stringify(phones).includes(hashOf(secret)));
  assert.deepEqual(phones.map(({ clients }) => clients), [[], []]);
  const { devices: [left] } = await (await openPage(admin)).next('hello');
  assert.deepEqual([left.paired, left.share], [false, null]);
});

test('somebody is removed: nothing of it is left', async t => {
  const { relay, server, admin, user } = await openTwo(t), { id } = await addClient(admin.page, admin.id), { id: own } = await addClient(user.page, user.id2);
  for (const [phone, client] of [[admin.id, id], [user.id2, own]]) {
    relay.send('usage', { phone, seq: 1, clients: [{ id: client, down: 5, up: 5, twice: 5 }] });
    await relay.next('stored');
  }
  for (const type of ['user.lock', 'user.remove']) admin.page.send(type, { id: user.id });
  await until(() => admin.page.got('users').at(-1)?.users.length === 1, 'the end');
  assert.deepEqual(stored(server, 'SELECT id FROM share_client UNION ALL SELECT client FROM share_usage'), [{ id }, { id }]);
  assert.deepEqual(relay.lists.at(-1).phones.map(phone => phone.id), [admin.id]);
  relay.send('usage', { phone: user.id2, seq: 2, clients: [{ id: own, down: 5, up: 5, twice: 5 }] });
  await relay.next('stored');
  relay.wanted([user.id2, 0]);
  relay.send('failed', { phone: user.id2, client: own, why: 'slow' });
  await flushed(admin.page);
  assert.deepEqual([stored(server, 'SELECT count(*) AS n FROM share_usage')[0].n, server.err], [1, '']);
});
