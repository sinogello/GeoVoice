import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStore } from '../store.js';
import { incoming, openApp } from './app.js';
import { Apple } from './apple.js';
import { addUser, fakeEnv, getCookie, openPage, openPhone, runNode, startCall, startServer, stateDir } from './helpers.js';

// Takes a database back to what it was before there were users.
const WITHOUT_USERS = `UPDATE owner SET seen = (SELECT seen FROM user WHERE id = 1); DROP TABLE login; DROP TABLE caller; DROP TABLE user;
  DROP INDEX message_user; DROP INDEX call_user; ${['device', 'message', 'call'].map(table => `ALTER TABLE ${table} DROP COLUMN user`).join('; ')}; PRAGMA user_version = 5`;

test('every commit is on the disk before it is confirmed', () => {
  const { db } = openStore(path.join(stateDir(), 'sms.db'));
  const read = pragma => Object.values(db.prepare(`PRAGMA ${pragma}`).get())[0];
  assert.deepEqual([read('journal_mode'), read('synchronous'), read('foreign_keys')], ['wal', 2, 1]);
});

test('an error in the middle takes everything back', () => {
  const { q, transaction } = openStore(':memory:').of(1);
  assert.throws(() => transaction(() => {
    q.pair.run('a', 'p', new Uint8Array(32), 1);
    throw new Error('x');
  }), /x/);
  assert.deepEqual(q.devices.all(), []);
  transaction(() => q.pair.run('a', 'p', new Uint8Array(32), 1));
  assert.equal(q.devices.all().length, 1, 'and the next one works');
});

test('an older release goes on with a newer database', async t => {
  const STATE_DIRECTORY = stateDir();
  const newer = new DatabaseSync(path.join(STATE_DIRECTORY, 'sms.db'));
  openStore(path.join(STATE_DIRECTORY, 'sms.db'));
  newer.exec("ALTER TABLE message ADD COLUMN starred INTEGER NOT NULL DEFAULT 0; CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT; PRAGMA user_version = 99");
  newer.close();
  const server = await startServer(t, {}, { STATE_DIRECTORY });
  const { page, app } = await openApp(server);
  const event = incoming();
  await app.sync({ events: [event] });
  await page.sms(event.id);
  const db = new DatabaseSync(path.join(STATE_DIRECTORY, 'sms.db'), { readOnly: true });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 99);
  db.close();
});

test('a database from before the list of calls', () => {
  const file = path.join(stateDir(), 'sms.db'), store = openStore(file), before = store.of(1);
  before.q.pair.run('a', 'p', new Uint8Array(32), 1);
  for (const [id, text] of [['1', '\x01您好'], ['2', '一\n\r二\r\n三\n\r'], ['3', '原样 1']]) before.q.receive.get(id, 'a', null, '10086', '10086', text, 1, null, 1);
  before.q.plug.run(50, 'a', 2, 1, '中国移动', '', '', 'cn');
  const line = before.q.lineOf.get('a', 2).id, [first, second, third] = ['a', 'b', 'c'].map(letter => letter.repeat(32));
  const note = ({ q }, id, line, from, at, thread = from) => q.receive.get(id, 'a', line, thread, from, '[未接来电]', at, null, at);
  note(before, second, null, '未知号码', 7);
  before.q.look.run(99, 99);
  note(before, first, line, '01055501234', 9);
  before.q.receive.get('from-somebody-who-writes-it', 'a', line, '10010', '10010', '[未接来电]', 1, null, 1);
  before.q.receive.get(third, 'a', line, '10010', '10010', '[未接来电]', 1, null, 1);
  before.q.eraseOne.run(third);
  store.db.exec(`${WITHOUT_USERS}; DROP TABLE call; ALTER TABLE device DROP COLUMN telegram; ALTER TABLE device DROP COLUMN telegram_wish; PRAGMA user_version = 3`);
  store.db.close();
  const { db, of } = openStore(file), after = of(1), { q } = after;
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  assert.deepEqual(q.page.all('10086', 99, 99).map(({ text }) => text), ['原样 1', '一\n二\n三', '您好'], 'received SMS from before tidy() are put right');
  assert.deepEqual(q.threads.all(99, 99).map(({ key }) => key), ['10010', '10086'], 'missed calls are no SMS any more');
  assert.deepEqual([...q.calls.iterate(99)].map(call => ({ ...call })), [
    { seq: 2, dir: 'in', number: '01055501234', model: '', own: '', label: '中国移动', slot: 1, at: 9, activeAt: null, endedAt: 9, reason: 'missed' },
    { seq: 1, dir: 'in', number: '', model: '', own: '', label: '', slot: -1, at: 7, activeAt: null, endedAt: 7, reason: 'missed' },
  ], 'but calls');
  assert.equal(q.missed.get().n, 1, 'and the owner knows one of them');
  note(after, 'd'.repeat(32), line, '91112222', 10, '+85291112222'); // by the older release, if the owner has gone back to it
  db.close();
  const again = openStore(file).of(1);
  assert.deepEqual([again.q.calls.all(99).map(({ number }) => number), again.q.threads.all(99, 99).length], [['+85291112222', '01055501234', ''], 2]);
});

test('what is there from before there were users belongs to the admin', async t => {
  const apple = await Apple.start(t);
  const server = await startServer(t, {}, apple.env);
  const { page, app } = await openApp(server), phone = await openPhone(server);
  await page.next('phones');
  page.send('bark.set', { token: 'a'.repeat(64), loud: true });
  const [seen, unread] = [incoming({ text: '看过的' }), incoming({ text: '没看过的' })];
  await app.sync({ events: [seen, unread] });
  page.send('sms.seen', { seq: (await page.sms(seen.id)).seq });
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'ended', reason: 'no_answer' });
  await page.next('calls');
  const look = async who => {
    const other = await openPage(who);
    const { devices, unread, seen, bark, calls, missed } = await other.next('hello');
    return { devices: devices.map(({ online, ...device }) => device), unread, seen, bark: bark.tail, calls, missed, threads: (await other.ask('sms.threads')).threads };
  };
  const before = await look(server);
  assert.deepEqual([before.devices.length, before.unread, before.bark, before.calls.length, before.threads.length], [1, 1, 'aaaa', 1, 1]);
  server.child.kill('SIGTERM');
  await server.exit;

  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  db.exec(WITHOUT_USERS);
  db.close();
  server.port = (await startServer(t, {}, server.env)).port;
  server.cookie = await getCookie(server);
  assert.deepEqual(await look(server), before);
  assert.equal((await app.sync()).status, 200);
  const user = await addUser(server, await openPage(server));
  assert.deepEqual(await look(user), { devices: [], unread: 0, seen: 0, bark: '', calls: [], missed: 0, threads: [] });
});

test('what a release that knows of no users has stored in between belongs to the user of the phone', () => {
  const file = path.join(stateDir(), 'sms.db'), store = openStore(file), admin = store.of(1).q;
  const { id } = store.access.addUser.get('小明', 1);
  admin.pair.run('a', 'p', new Uint8Array(32), 1);
  store.of(id).q.pair.run('b', 'q', new Uint8Array(32), 1);
  for (const device of ['a', 'b']) admin.receive.get(`to ${device}`, device, null, '10086', '10086', device, 1, null, 1);
  store.db.close();
  const { of } = openStore(file);
  assert.deepEqual([1, id].map(user => of(user).q.page.all('10086', 99, 99).map(({ text }) => text)), [['a'], ['b']]);
});

test('without a usable database the server does not start', async t => {
  const { env } = fakeEnv({ STATE_DIRECTORY: '/nonexistent' });
  const run = runNode(t, 'server.js', { env });
  assert.equal(await run.exit, 1);
  assert.match(run.err, /^不能启动：.+\n$/);
  assert.equal(run.out, '');
});
