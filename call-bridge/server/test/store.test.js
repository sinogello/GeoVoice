import assert from 'node:assert/strict';
import fs, { readFileSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStore } from '../store.js';
import { incoming, openApp } from './app.js';
import { Apple } from './apple.js';
import { addUser, fakeEnv, getCookie, openPage, openPhone, runNode, startCall, startServer, stateDir, until } from './helpers.js';

// Takes a database back to what it was before mobile data could be shared,
const WITHOUT_SHARING = `DROP TRIGGER share_end; DROP TABLE share_client; DROP TABLE share_usage;
  ${['on', 'paused', 'day', 'month', 'open', 'key', 'seq'].map(name => `ALTER TABLE device DROP COLUMN share_${name}`).join('; ')}; PRAGMA user_version = 6`;
// and before there were users.
const WITHOUT_USERS = `${WITHOUT_SHARING}; UPDATE owner SET seen = (SELECT seen FROM user WHERE id = 1); DROP TABLE login; DROP TABLE caller; DROP TABLE user;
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

test('an SMS that is deleted loses its contents and nothing else', () => {
  const { db, of } = openStore(':memory:'), { q, wipe } = of(1);
  const all = () => db.prepare('SELECT * FROM message ORDER BY seq').all().map(row => ({ ...row }));
  q.pair.run('a', 'p', new Uint8Array(32), 1);
  q.plug.run(50, 'a', 2, 1, '', '', '', 'cn');
  const line = q.lineOf.get('a', 2).id, text = '验证码 1234';
  const receive = (id, from = '95588') => q.receive.get(id, 'a', line, from, from, text, 1, 2, 3);
  for (const id of ['1', '2', '3']) receive(id);
  receive('4', '10086');
  for (const state of ['queued', 'accepted', 'sent', 'failed']) {
    q.queue.get(state, 'a', line, '95588', '95588', '你好', 7, 8, 9);
    db.prepare('UPDATE message SET state = ?, handed_at = 5, error = ? WHERE id = ?').run(state, state === 'failed' ? 'x' : '', state);
  }
  db.exec("UPDATE message SET read = 1 WHERE id = '2'");

  const before = all(), room = q.stored.get().n, size = Buffer.byteLength(text) + 4 * 5 + 300;
  assert.deepEqual([1, 2].map(() => wipe(() => q.eraseOne.run('1')).changes), [1, 0]);
  wipe(() => q.erase.run('95588', Number.MAX_SAFE_INTEGER));
  assert.deepEqual(all(), before.map(row => (row.thread === '10086' || ['queued', 'accepted'].includes(row.id) ? row
    : { ...row, deleted: 1, thread: '', address: '', text: '', parts: row.dir === 'in' ? size : 9 })));
  assert.equal(q.stored.get().n, room - 2 * (6 + 4 * 5), 'it keeps its room, but for the few that the page has sent');
  assert.equal(receive('1'), undefined, 'the phone reports it once more: it does not come back');
});

// With these lengths, deleted in this order, taking the rows out and putting them in anew has left all of one text in the file.
test('no text of a deleted SMS is left in the file', () => {
  const sizes = [202, 903, 222, 224, 127, 194, 99, 30, 804, 50, 236, 641, 210, 112, 201, 514, 568, 137, 38, 210, 448, 224, 202, 143, 92, 199];
  const file = path.join(stateDir(), 'sms.db'), { of } = openStore(file), { q, wipe } = of(1), now = Date.now();
  const tag = n => String(n).padStart(6, '0'), id = n => `id-${tag(n)}-0123456789abcdef01234567`;
  q.pair.run('a'.repeat(12), 'p', new Uint8Array(32), 1);
  sizes.forEach((_, n) => q.receive.get(id(n), 'a'.repeat(12), null, '95588', '95588', `<A${tag(n)}>${'w'.repeat(sizes[n])}<Z${tag(n)}>`, now, null, now));
  const order = [19, 8, 23, 10, 24, 4, 21, 9];
  for (const n of order) wipe(() => q.eraseOne.run(id(n)));
  const left = ['', '-wal', '-shm'].map(end => readFileSync(file + end, 'latin1')).join('');
  const gone = sizes.map((_, n) => n).filter(n => !left.includes(`<A${tag(n)}>`) && !left.includes(`<Z${tag(n)}>`));
  assert.deepEqual(gone, order.toSorted((x, y) => x - y));
});

// With these numbers, deleted in this order, 38 of them have stayed in the file, where entries of an index had been before SQLite moved them.
test('no number of a deleted SMS is left once the file has been written anew, and all the rest is as before', () => {
  const file = path.join(stateDir(), 'sms.db'), { db, access, of, tidy } = openStore(file), { q, wipe, transaction } = of(1);
  const number = n => `+999${String(n * 7919 % 1e8).padStart(8, '0')}`, ids = Array.from({ length: 800 }, (_, n) => n);
  db.exec('PRAGMA synchronous = OFF');
  // The order of these is that of their row ids. They do not come in it by any other column.
  for (const id of ['c', 'a', 'b']) q.pair.run(id, `phone ${id}`, new Uint8Array(32), 1);
  for (const id of ['z', 'x', 'y']) access.enter.run(id, 1, new Uint8Array(32), id, 1, 1, null);
  transaction(() => ids.forEach(n => q.receive.get(`id-${n}`, 'a', null, number(n), number(n), 'x', 1, null, 1)));
  const gone = ids.slice(0, 640).map(n => n * 399 % 800);
  for (const n of gone) wipe(() => q.eraseOne.run(`id-${n}`));

  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => name);
  const all = () => [q.devices.all(), access.logins.all(1), q.threads.all(1e9, 1e9), ...tables.map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all())];
  const before = all(), size = statSync(file).size;
  tidy();
  assert.deepEqual(all(), before);
  assert.deepEqual([q.devices.all(), access.logins.all(1)].map(rows => rows.map(({ id }) => id).join('')), ['cab', 'zxy']);
  assert.deepEqual(['integrity_check', 'temp_store'].map(name => Object.values(db.prepare(`PRAGMA ${name}`).get())[0]), ['ok', 0]);
  assert.ok(statSync(file).size < size);
  const left = ['', '-wal', '-shm'].map(end => readFileSync(file + end, 'latin1')).join('');
  assert.deepEqual(ids.filter(n => !left.includes(number(n))), gone.toSorted((x, y) => x - y));

  const { mtimeMs } = statSync(file);
  tidy();
  assert.equal(statSync(file).mtimeMs, mtimeMs, 'not again before something else has been deleted');
  wipe(() => ids.forEach(n => q.eraseOne.run(`id-${n}`)));
  const full = statSync(file).size;
  tidy();
  assert.ok(statSync(file).size < full);
});

test('the file is not written anew with 50 MB in it or on a disk that is nearly full, but the log is emptied', t => {
  let room = 0;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(fs, 'statfsSync', () => ({ bavail: room, bsize: 1 }));
  syncBuiltinESMExports();
  const file = path.join(stateDir(), 'sms.db'), { db, of, tidy } = openStore(file), { q, wipe, transaction } = of(1);
  const size = () => (tidy(), statSync(file).size), text = 'x'.repeat(1e6), ids = Array.from({ length: 52 }, (_, n) => `id-${n}`);
  db.exec('PRAGMA synchronous = OFF; PRAGMA busy_timeout = 1');
  q.pair.run('a', 'p', new Uint8Array(32), 1);
  transaction(() => ids.forEach(id => q.receive.get(id, 'a', null, '95588', '95588', text, 1, null, 1)));
  room = 1e9;
  wipe(() => q.eraseOne.run(ids[0]));
  const full = size();
  assert.ok(full > 52e6);
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec('BEGIN; SELECT count(*) FROM message');
  wipe(() => ids.slice(0, 50).forEach(id => q.eraseOne.run(id)));
  reader.close();
  room = 6e6; // three times of what is left would be a little more
  assert.deepEqual([size(), statSync(`${file}-wal`).size], [full, 0]);
  room = 7e6;
  assert.ok(size() < 3e6);
});

test('the file is written anew later if another program is reading it', () => {
  const file = path.join(stateDir(), 'sms.db'), { db, of, tidy } = openStore(file), { q, wipe } = of(1);
  const reader = new DatabaseSync(file, { readOnly: true }), sizes = () => ['', '-wal'].map(end => statSync(file + end).size);
  db.exec('PRAGMA busy_timeout = 1');
  q.pair.run('a', 'p', new Uint8Array(32), 1);
  q.receive.get('1', 'a', null, '95588', '95588', 'x'.repeat(1e6), 1, null, 1);
  wipe(() => q.eraseOne.run('1'));
  reader.exec('BEGIN; SELECT count(*) FROM message');
  tidy();
  const before = sizes();
  assert.ok(before[0] > 1e6);
  tidy();
  assert.deepEqual(sizes(), before, 'the log does not grow');
  reader.close();
  tidy();
  assert.ok(sizes()[0] < 1e6);
});

test('the server writes the file anew by itself', async t => {
  const server = await startServer(t, { tidy: 100 }), { page, app } = await openApp(server);
  const file = path.join(server.env.STATE_DIRECTORY, 'sms.db'), events = Array.from({ length: 8 }, () => incoming({ text: 'x'.repeat(30_000) }));
  await app.sync({ events });
  page.send('sms.delete', { thread: '95588', upTo: 99 });
  await until(() => page.got('sms').some(({ deleted }) => deleted), 'the end of these SMS'); // which are all in the file by then
  await until(() => statSync(file).size < 8 * 30_000, 'a smaller file');
  assert.equal((await app.sync({ events: [incoming()] })).status, 200);
  assert.equal(server.err, '');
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
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7);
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

test('a release that knows of no sharing pairs a phone and removes it, and the clients go as well', () => {
  const { db, of } = openStore(':memory:'), { q } = of(1);
  db.exec("INSERT INTO device (id, phone_id, secret, model, version, can_send, problems, seen_at) VALUES ('a', 'p', x'00', '', '', 0, '[]', 1)");
  const fresh = { ...q.sharing.get('a') };
  assert.deepEqual(fresh, { id: 'a', version: '', on: null, paused: 0, day: 2e9, month: 20e9, open: 0, hash: null, seq: 0, usedDay: 0, usedMonth: 0 });
  q.shares.run(1, 'a');
  q.setSharing.run(1, 10e6, 10e6, 'a');
  q.number.run(7, 'hash', 'a');
  const { id } = q.addClient.get('a', 'Mac', 'hash', 1);
  q.use.run('a', id, 1, 2, 3);
  q.reported.run(4, 'a');
  db.exec("UPDATE device SET secret = NULL WHERE id = 'a'");
  assert.equal(q.sharing.get('a'), undefined);
  db.exec("UPDATE device SET secret = x'01' WHERE id = 'a'"); // the same phone once more
  assert.deepEqual({ ...q.sharing.get('a') }, { ...fresh, open: 7, seq: 4 }, 'only these two go on counting');
  assert.deepEqual(q.clients.all('a'), []);
  assert.equal(q.addClient.get('a', 'Mac', 'hash', 1).id, id + 1, 'and the id of a client');
  db.exec("UPDATE device SET secret = NULL WHERE id = 'a'; DELETE FROM device WHERE id = 'a'"); // as with its user: nothing points to it any more
});

test('without a usable database the server does not start', async t => {
  const { env } = fakeEnv({ STATE_DIRECTORY: '/nonexistent' });
  const run = runNode(t, 'server.js', { env });
  assert.equal(await run.exit, 1);
  assert.match(run.err, /^不能启动：.+\n$/);
  assert.equal(run.out, '');
});
