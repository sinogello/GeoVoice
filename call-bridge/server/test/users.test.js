// Several people on one server: how the admin lets them in, and that nothing gets from one to another.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { App, CN, HK, incoming, openApp, pairApp, sendSms, status } from './app.js';
import { Apple } from './apple.js';
import { addUser, as, connectPhone, flushed, getCookie, login, me, NUMBER, open, openPage, openPhone, ORIGIN, pairCaller, request, restart, settled, signedCookie, sleep, startServer, until } from './helpers.js';

const SIM = { id: CN.sub, slot: 0, label: '中国移动', number: '', country: 'cn' };
const CAN = { version: '1.2', sims: [SIM], can: ['incoming'] };
const DAY = 24 * 3600, BOTH = '+8613800138000'; // writes to both of them
const id = letter => letter.repeat(32);
const near = (value, wanted = Date.now()) => assert.ok(Math.abs(value - wanted) < 5000, `${value} is not about ${wanted}`);
const ring = (phone, callId, number = NUMBER) => phone.send('call.incoming', { callId, number, sim: SIM.id, at: Date.now() });
const miss = (phone, callId, number = NUMBER) => phone.send('call.missed', { callId, number, sim: SIM.id, at: Date.now() });
const say = (phone, callId, state, reason) => phone.send('call.state', { callId, state, reason });
const remove = (page, one) => ['user.lock', 'user.remove'].forEach(type => page.send(type, { id: one }));
const newCode = async page => (await page.ask('device.code')).code;
const pairs = (server, code, phoneId, headers, model) => request(server, 'POST', '/caller/pair', { headers, body: JSON.stringify({ code, phoneId, model }) });
const usersOf = async server => (await (await openPage(server)).next('hello')).users;

// Resolves once the admin's page has been told of users that are as wanted.
const told = (page, right) => until(() => { const last = page.got('users').at(-1)?.users; return last && right(last) && last; }, 'the users');

// Gives somebody a page, a phone for calls and one for SMS.
async function equip(user, phoneId) {
  user.page = await openPage(user);
  user.login = (await user.page.next('hello')).login;
  if (user.id) user.token = await pairCaller(user, user.page, phoneId);
  user.phone = await openPhone(user, { id: phoneId, hello: CAN });
  await user.page.next('phones');
  user.app = await pairApp(user, user.page);
  return Object.assign(user, { phoneId });
}

async function openBoth(t, timers, env) {
  const server = await startServer(t, timers, env);
  server.cookie = await getCookie(server);
  const admin = await equip(as(server, server.cookie), 'phone-of-the-admin');
  const user = await equip(await addUser(server, admin.page), 'phone-of-somebody');
  await Promise.all([admin, user].map(news));
  return { server, admin, user };
}

async function call(user, mode = 'sim') {
  user.page.send('call.start', { number: NUMBER, mode });
  const { callId } = await user.page.next('call.accepted');
  assert.equal((await user.phone.next('call.start')).callId, callId);
  return callId;
}

async function getSms(user, fields) {
  const event = incoming({ from: BOTH, ...fields });
  await user.app.sync({ events: [event] });
  await user.page.sms(event.id);
  return event.id;
}

// All that a page of this user gets to see.
async function sight(user) {
  const page = await openPage(user);
  const { logins, users, ...hello } = await page.next('hello');
  const { threads } = await page.ask('sms.threads');
  const messages = [];
  for (const { key } of threads) messages.push(...(await page.ask('sms.messages', { thread: key })).messages);
  page.ws.close();
  await page.closed;
  return { ...hello, logins: logins.map(one => [one.id, one.online]), threads, messages };
}

// Everything that has come for this user since the last look. That another one has logged in or got a ticket is something the admin may know.
async function news({ page, phone }) {
  await Promise.all([page, phone].map(flushed));
  return [...page.inbox.splice(0), ...phone.inbox.splice(0)].filter(({ type }) => type !== 'users');
}

test('the admin adds somebody, who gets in with the ticket and has a place of their own', async t => {
  const server = await startServer(t);
  const page = await openPage(server), second = await openPage(server);
  const { user: { name }, users: [first, ...none] } = await page.next('hello');
  assert.deepEqual([{ ...first, madeAt: 0, seenAt: 0 }, none], [{ id: 1, name, madeAt: 0, seenAt: 0, logins: 1, phones: 0, ticketUntil: null }, []]);
  near(first.seenAt);

  page.send('user.add', { name: ' 小明\u3000' });
  await until(() => page.got('user.ticket').length, 'the ticket');
  const { users } = page.inbox.slice(0, page.inbox.findIndex(({ type }) => type === 'user.ticket')).findLast(({ type }) => type === 'users');
  const { id, ticket, seconds } = await page.next('user.ticket');
  assert.deepEqual([users[0].id, { ...users[1], madeAt: 0, ticketUntil: 0 }, seconds], [1, { id, name: '小明', madeAt: 0, seenAt: null, logins: 0, phones: 0, ticketUntil: 0 }, 7 * DAY]);
  near(users[1].madeAt);
  near(users[1].ticketUntil, Date.now() + 7 * DAY * 1000);
  assert.deepEqual(await told(second, ([, added]) => added), users);
  assert.deepEqual(second.got('user.ticket'), [], 'only for the page that has asked');

  const own = await openPage(as(server, await getCookie(server, ticket)));
  const { build, login: login_, logins, ...hello } = await own.next('hello');
  assert.deepEqual(hello, {
    type: 'hello', phones: [], call: null, devices: [], unread: 0, seen: 0, bark: null, share: null, calls: [], missed: 0, user: { id, name: '小明', admin: false }, older: false, users: null, callers: [],
  });
  assert.deepEqual(logins.map(one => one.id), [login_]);
  for (const one of [page, second]) near((await told(one, ([, added]) => added.logins === 1 && added.ticketUntil === null))[1].seenAt);
  assert.equal((await login(server, ticket)).status, 401);
});

test('a name has 1 to 30 characters', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const { user } = await page.next('hello');
  for (const name of ['', '   ', '\u3000\n\t', 'x'.repeat(31), 5, null, undefined, ['小明'], {}]) for (const type of ['user.add', 'user.name']) page.send(type, { id: 1, name });
  await flushed(page);
  assert.deepEqual(page.inbox, []);
  for (const [name, kept] of [['x', 'x'], [` ${'长'.repeat(30)} `, '长'.repeat(30)], ['小明', '小明'], ['小明', '小明'], ['__proto__', '__proto__']]) {
    page.send('user.add', { name });
    const { id } = await page.next('user.ticket');
    assert.equal(page.got('users').at(-1).users.find(one => one.id === id).name, kept);
  }
  const users = await usersOf(server);
  assert.deepEqual([users.length, users[0].name, new Set(users.map(one => one.id)).size], [6, user.name, 6]);
});

test('renaming somebody, giving them another ticket and locking them out', async t => {
  const { server, admin, user } = await openBoth(t);
  const { page } = admin, second = await openPage(server);
  page.send('user.name', { id: user.id, name: ' 小红 ' });
  for (const one of [page, second]) await told(one, ([, { name }]) => name === '小红');
  assert.equal((await (await openPage(user)).next('hello')).user.name, '小红');
  page.send('user.name', { id: 1, name: '我' });
  await told(second, ([{ name }]) => name === '我');
  assert.equal((await (await openPage(server)).next('hello')).user.name, '我');

  const newTicket = async () => {
    page.inbox = [];
    page.send('user.ticket', { id: user.id });
    const { ticket, ...rest } = await page.next('user.ticket');
    assert.deepEqual(rest, { type: 'user.ticket', id: user.id, seconds: 7 * DAY });
    near(page.got('users').at(-1).users[1].ticketUntil, Date.now() + 7 * DAY * 1000);
    return ticket;
  };
  const first = await newTicket(), next = await newTicket();
  assert.equal((await login(server, first)).status, 401);
  const other = as(server, await getCookie(server, next)), last = await newTicket();
  assert.equal((await (await openPage(other)).next('hello')).user.id, user.id);
  const sms = await getSms(user);

  const pages = [user.page, await openPage(other)];
  page.send('user.lock', { id: user.id });
  await Promise.all(pages.map(({ closed }) => closed));
  for (const one of [page, second]) await told(one, ([, { logins, ticketUntil, phones }]) => logins === 0 && ticketUntil === null && phones);
  for (const { cookie } of [user, other]) assert.equal((await me(server, cookie)).status, 401);
  assert.equal((await login(server, last)).status, 401);
  assert.deepEqual([second.got('user.ticket'), page.ws.readyState, user.phone.ws.readyState], [[], 1, 1]);

  // What belongs to them is still there, and their phones go on.
  assert.equal((await user.app.sync({ events: [incoming({ from: BOTH })] })).status, 200);
  const back = await openPage(as(server, await getCookie(server, await newTicket())));
  const { unread, phones } = await back.next('hello');
  assert.deepEqual([unread, phones.map(phone => phone.id)], [2, [user.phoneId]]);
  assert.ok((await back.ask('sms.messages', { thread: BOTH })).messages.some(one => one.id === sms));
});

test('a ticket of the admin for somebody is good until it expires', async t => {
  const server = await startServer(t, { userTicket: 300 });
  const page = await openPage(server);
  page.send('user.add', { name: '小明' });
  const { ticket } = await page.next('user.ticket');
  await sleep(350);
  const { status: refused, body } = await login(server, ticket);
  assert.deepEqual([refused, JSON.parse(body)], [401, { reason: 'expired' }]);
  assert.equal((await usersOf(server))[1].ticketUntil, null);
});

test('nobody but the admin has anything to do with the users', async t => {
  const { admin, user } = await openBoth(t);
  const third = await openPage(await addUser(admin, admin.page, '第三个'));
  await third.next('hello');
  const { id: other } = (await usersOf(admin))[2];
  await flushed(user.page);
  assert.deepEqual([user.page.got('users'), third.inbox], [[], []]);
  const before = (await usersOf(admin)).map(({ seenAt, ...rest }) => rest);
  for (const one of [1, user.id, other]) {
    for (const [type, body] of [['user.ticket'], ['user.name', { name: 'x' }], ['user.lock'], ['user.remove'], ['user.add', { name: 'x' }]]) user.page.send(type, { id: one, ...body });
  }
  user.page.send('login.end', { id: 'older' });
  assert.deepEqual(await news(user), []);
  assert.deepEqual((await usersOf(admin)).map(({ seenAt, ...rest }) => rest), before);
  assert.deepEqual([(await sight(user)).logins, third.ws.readyState, (await sight(admin)).older], [[[user.login, true]], 1, true]);
});

test('the admin is told when somebody has another phone, or one less', async t => {
  const { admin, user } = await openBoth(t);
  const { device } = await pairApp(user, user.page);
  await told(admin.page, ([, { phones }]) => phones === 2);
  user.page.send('device.remove', { id: device.id });
  await told(admin.page, ([, { phones }]) => phones === 1);
});

test('the admin can neither be locked out nor removed', async t => {
  const { server, admin } = await openBoth(t);
  const before = (await usersOf(server)).map(({ seenAt, ...rest }) => rest);
  for (const one of [1, 0, -1, 1.5, 99, '1', '2', null, undefined, [2], {}]) for (const type of ['user.lock', 'user.remove', ...(one === 1 ? [] : ['user.ticket'])]) admin.page.send(type, { id: one });
  assert.deepEqual(await news(admin), []);
  assert.deepEqual([admin.page.ws.readyState, admin.phone.ws.readyState, (await me(admin)).status], [1, 1, 204]);
  assert.deepEqual((await usersOf(server)).map(({ seenAt, ...rest }) => rest), before);
});

// ---- removing somebody

test('nobody is removed who is still logged in somewhere', async t => {
  const { server, admin, user } = await openBoth(t);
  await getSms(user);
  await news(user);
  const before = await sight(user);
  admin.page.send('user.remove', { id: user.id });
  assert.deepEqual([await news(admin), await news(user), await sight(user)], [[], [], before]);
  user.page.send('login.end', { id: user.login });
  await user.page.closed;
  admin.page.send('user.remove', { id: user.id });
  await told(admin.page, users => users.length === 1);

  // Nor is it too late for somebody who has never been there.
  admin.page.send('user.add', { name: '没来过的' });
  const { id: never, ticket } = await admin.page.next('user.ticket');
  admin.page.send('user.remove', { id: never });
  await told(admin.page, users => users.length === 1);
  assert.equal((await login(server, ticket)).status, 401);
});

// Every row of every table.
function rows({ env }) {
  const db = new DatabaseSync(path.join(env.STATE_DIRECTORY, 'sms.db'), { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  const all = tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]);
  db.close();
  return Object.fromEntries(all);
}

const counts = tables => Object.fromEntries(Object.entries(tables).map(([name, all]) => [name, all.length]));

for (const state of ['is on', 'rings']) test(`somebody is removed while a call ${state}: nothing of theirs is left, and nothing comes later`, async t => {
  const apple = await Apple.start(t);
  const { server, admin, user } = await openBoth(t, { hangup: 100, clientWait: 100, phoneWait: 100, callLimit: 500, barkRing: 100 }, apple.env);
  const [mine, theirs] = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  admin.page.send('bark.set', { token: mine, loud: false });
  await getSms(admin, { text: 'of the admin' });
  miss(admin.phone, id('a'));
  await admin.page.next('calls');
  const before = await sight(admin), second = await openPage(server);

  // Somebody with all there is, beside what is there already.
  admin.page.send('user.add', { name: '要走的人' });
  const { id: gone, ticket } = await admin.page.next('user.ticket');
  const start = rows(server); // only the user and the ticket
  const one = await equip(as(server, await getCookie(server, ticket), { id: gone }), 'phone-that-goes');
  one.page.send('bark.set', { token: theirs, loud: true });
  const device = as(server, await getCookie(server, (await one.page.ask('login.ticket')).ticket)), other = await openPage(device);
  const pending = (await one.page.ask('login.ticket')).ticket;
  await getSms(one, { text: '他们的短信' });
  const sent = await sendSms(one.page, one.app, { text: '他们发的' });
  await one.app.sync();
  await one.app.sync({ events: [status(sent, 'accepted')] });
  miss(one.phone, id('b'), '01055509876');
  await one.page.next('calls');
  let callId;
  if (state === 'is on') {
    callId = await call(one);
    say(one.phone, callId, 'active');
    await until(() => one.page.got('call.state').length, 'the call');
  } else {
    ring(one.phone, callId = id('c'), '01055509876');
    await one.page.next('call.incoming');
  }
  const held = one.app.sync({ wait: 60 });
  await sleep(50);
  await news(admin);

  // Whoever has logged out everywhere can be removed as well.
  if (state === 'is on') admin.page.send('user.lock', { id: gone });
  else for (const { cookie } of [one, device]) await request(server, 'POST', '/api/logout', { headers: { Cookie: cookie } });
  for (let n = 0; n < 2; n++) admin.page.send('user.remove', { id: gone });
  await Promise.all([held, one.page.closed, other.closed, one.phone.closed]);
  if (state === 'is on') assert.deepEqual(one.phone.got('call.hangup').map(m => m.callId), [callId], 'the call does not go on by itself');
  for (const page of [admin.page, second]) await told(page, users => users.every(user => user.id !== gone));
  assert.equal((await usersOf(server)).length, 2);
  apple.got = [];

  for (const { cookie } of [one, device]) {
    assert.equal((await me(server, cookie)).status, 401);
    assert.equal((await open(server, '/ws/client', { Cookie: cookie, Origin: ORIGIN })).status, 401);
  }
  for (const typed of [ticket, pending]) assert.equal((await login(server, typed, { ip: '192.0.2.7' })).status, 401);
  assert.equal((await one.app.sync()).status, 401);
  assert.equal((await connectPhone(one, one.phoneId)).status, 401);

  await sleep(900); // until all clocks of the call have run out
  assert.deepEqual(apple.got.filter(({ token }) => token === theirs), []);
  const left = rows(server);
  for (const trace of ['要走的人', '他们', '01055509876', theirs, one.login, one.app.device.id, one.app.phoneId, one.phoneId, callId, sent]) assert.ok(!JSON.stringify(left).includes(trace), `${trace} is still there`);
  assert.deepEqual(counts(left), { ...counts(start), user: 2 });
  assert.deepEqual([await news(admin), await news(user), server.err], [[], [], '']);
  assert.deepEqual(await sight(admin), before);
});

test('what is deleted is not in the files of the database any more', async t => {
  const { server, admin, user } = await openBoth(t);
  const dir = server.env.STATE_DIRECTORY;
  const inFiles = text => readdirSync(dir).some(file => readFileSync(path.join(dir, file)).includes(text));
  const sms = await getSms(user, { text: 'the first secret' }), thread = (await user.page.ask('sms.threads')).threads[0].key;
  assert.ok(inFiles('the first secret'));
  user.page.send('sms.delete', { id: sms });
  await flushed(user.page);
  assert.ok(!inFiles('the first secret'));

  await getSms(user, { text: 'the second secret' });
  user.page.send('sms.delete', { thread, upTo: Number.MAX_SAFE_INTEGER });
  miss(user.phone, id('a'), '01055509876');
  await user.page.next('calls');
  assert.deepEqual(['the second secret', '01055509876'].map(inFiles), [false, true]);
  user.page.send('calls.clear', { upTo: Number.MAX_SAFE_INTEGER });
  await flushed(user.page);
  assert.ok(!inFiles('01055509876'));

  await getSms(user, { text: 'the third secret' });
  assert.deepEqual(['the third secret', user.name].map(inFiles), [true, true]);
  remove(admin.page, user.id);
  await told(admin.page, users => users.length === 1);
  assert.deepEqual(['the third secret', user.name].map(inFiles), [false, false]);
});

test('whoever comes after somebody who was removed finds nothing of them', async t => {
  const { server, admin, user } = await openBoth(t);
  await getSms(user);
  remove(admin.page, user.id);
  await user.page.closed;
  const next = await addUser(server, admin.page, '后来的');
  const { devices, phones, calls, unread, threads } = await sight(next);
  assert.deepEqual([devices, phones, calls, unread, threads], [[], [], [], 0, []]);
  assert.equal((await me(user)).status, 401);
  // Their phones can come back, to whoever shows them a code.
  const page = await openPage(next), app = new App(server, { phoneId: user.app.phoneId });
  assert.equal((await app.pair(await newCode(page))).status, 200);
  next.token = await pairCaller(server, page, user.phoneId);
  assert.equal((await openPhone(next, { id: user.phoneId })).ws.readyState, 1);
  assert.equal((await user.app.sync()).status, 401);
});

test('a server that is started again knows them all', async t => {
  const { server, admin, user } = await openBoth(t);
  await getSms(user, { text: '给他的' });
  miss(user.phone, id('b'));
  await user.page.next('calls');
  admin.page.send('user.add', { name: '还没来的' });
  const { ticket } = await admin.page.next('user.ticket');
  await addUser(server, admin.page, '走了的');
  remove(admin.page, (await usersOf(server))[3].id);
  await told(admin.page, users => users.length === 3);
  const sights = [await sight(admin), await sight(user)], users = await usersOf(server);

  const again = await restart(server);
  const plain = ({ devices, phones, logins, ...rest }) => ({ ...rest, devices: devices.map(({ online, seenAt, ...device }) => device), logins: logins.map(([one]) => one) });
  assert.deepEqual([await sight(admin), await sight(user)].map(plain), sights.map(plain));
  assert.deepEqual((await usersOf(server)).map(({ seenAt, ...rest }) => rest), users.map(({ seenAt, ...rest }) => rest));
  for (const { app } of [admin, user]) assert.equal((await app.sync()).status, 200);
  for (const one of [admin, user]) {
    const page = await openPage(one);
    await openPhone(one, { id: one.phoneId });
    assert.deepEqual((await page.next('phones')).phones.map(phone => [phone.id, phone.own]), [[one.phoneId, one === user]]);
  }
  assert.equal((await connectPhone(admin, user.phoneId)).status, 401);
  assert.equal((await (await openPage(as(server, await getCookie(server, ticket)))).next('hello')).user.name, '还没来的');
  assert.equal(again.err, '');
});

// ---- nothing gets from one to another

// Every message of a page that names something by its id.
const naming = ({ phoneId, device, login, line, sms, callId }) => [
  ['call.start', { number: NUMBER, mode: 'sim', phone: phoneId, sim: SIM.id }], ['call.start', { mode: 'test', phone: phoneId }],
  ['call.answer', { callId }], ['call.silence', { callId }], ['call.resume', { callId }], ['call.phoneMic', { callId, muted: false }],
  ['rtc.offer', { callId, sdp: 'x' }], ['rtc.ice', { callId, candidate: { candidate: 'x' } }], ['call.hangup', { callId, error: 'Timeout' }], ['call.hangup', { callId }],
  ['sms.send', { id: 'a-new-one-that-nobody-has', line, to: BOTH, text: '你好', age: 0 }], ['sms.send', { id: sms, line, to: BOTH, text: '你好', age: 0 }],
  ['sms.delete', { id: sms }], ['device.telegram', { id: device, on: true }], ['device.remove', { id: device }], ['caller.remove', { id: phoneId }], ['login.end', { id: login }],
];

for (const asks of ['somebody', 'the admin']) test(`what ${asks} asks for with the ids of another user does not exist`, async t => {
  const { admin, user } = await openBoth(t);
  const [asking, other] = asks === 'the admin' ? [admin, user] : [user, admin];
  other.app.phone.telegram = false; // it could be switched
  await getSms(other);
  const sms = await sendSms(other.page, other.app, { to: BOTH, text: '你好' });
  ring(other.phone, id('a'));
  await other.page.next('call.incoming');
  for (const state of ['rings', 'is on']) {
    if (state === 'is on') {
      other.page.send('call.answer', { callId: id('a') });
      await other.phone.next('call.answer');
      say(other.phone, id('a'), 'active');
      await other.page.next('call.state');
    }
    await news(other);
    const before = await sight(other);
    const theirs = { phoneId: other.phoneId, device: other.app.device.id, login: other.login, line: other.app.line, sms, callId: id('a') };
    const nobodys = { phoneId: 'phone-of-nobody', device: 'A'.repeat(12), login: 'A'.repeat(12), line: 999, sms: randomUUID(), callId: id('f') };
    const answers = {};
    for (const [whose, ids] of Object.entries({ theirs, nobodys })) {
      answers[whose] = [];
      for (const [type, body] of naming(ids)) {
        asking.page.send(type, body);
        const heard = JSON.stringify(await news(asking));
        answers[whose].push([type, ...JSON.parse(Object.values(ids).filter(one => typeof one === 'string').reduce((text, one) => text.replaceAll(one, 'ID'), heard))]);
      }
    }
    assert.deepEqual(answers.theirs, answers.nobodys, `the call ${state}`);
    assert.ok(answers.theirs.some(([type, answer]) => type === 'sms.send' && answer.reason === 'no_line'));
    assert.deepEqual(await news(other), []);
    assert.deepEqual(await sight(other), before);
  }
  assert.deepEqual([other.page.ws.readyState, other.phone.ws.readyState], [1, 1]);
  assert.deepEqual((await other.app.sync()).send.map(one => one.id), [sms]);
});

test('what a page asks for without an id is about its own', async t => {
  const { admin, user } = await openBoth(t, {}, (await Apple.start(t)).env);
  for (const [n, one] of [admin, user].entries()) {
    one.page.send('bark.set', { token: `${n}`.repeat(64), loud: false });
    one.text = `for ${n}`;
    await getSms(one, { text: one.text });
    await getSms(one, { from: '10086', text: one.text });
    miss(one.phone, id(`${n}`));
    await one.page.next('calls');
  }
  for (const [asking, other] of [[user, admin], [admin, user]]) {
    const { messages: own, calls } = await sight(asking), before = await sight(other);
    await news(other);
    assert.deepEqual([own.map(({ text }) => text), calls.length], [[asking.text, asking.text], 1]);
    for (const [type, body] of [
      ['sms.seen', { thread: BOTH, seq: 1e9 }], ['sms.seen', { seq: 1e9 }], ['calls.seen', { upTo: 1e9 }], ['calls.clear', { upTo: 1e9 }], ['sms.delete', { thread: BOTH, upTo: 1e9 }],
      ['bark.set', { loud: true }], ['bark.test'], ['bark.off'], ['device.code'], ['login.ticket'],
    ]) asking.page.send(type, body);
    await until(() => asking.page.got('bark').length >= 3, 'an answer to each');
    const seen = asking.page.got('sms').filter(m => m.seen).at(-1).seen;
    await news(asking);
    assert.deepEqual(await news(other), []);
    assert.deepEqual(await sight(other), before);
    const { threads, unread, missed, calls: none, bark } = await sight(asking);
    assert.deepEqual([threads.map(({ key }) => key), unread, missed, none, bark.on], [['10086'], 0, 0, [], false]);
    assert.equal(seen, Math.max(...own.map(({ seq }) => seq)), 'not even how many SMS there are in all');
  }
});

test('what a phone says is about its own', async t => {
  const { admin, user } = await openBoth(t);
  const sms = await sendSms(admin.page, admin.app);
  await news(admin);
  await user.app.sync({ events: [status(sms, 'sent')] });
  assert.deepEqual([await news(admin), await news(user), (await admin.app.sync()).send.map(one => one.id)], [[], [], [sms]]);
  const mixed = [admin, user].map(({ app }) => app.token.split('.'));
  for (const token of [`${mixed[0][0]}.${mixed[1][1]}`, `${mixed[1][0]}.${mixed[0][1]}`]) assert.equal((await user.app.sync({ token })).status, 401);

  // What a daemon says about a call of the other one is what it says about one that nobody knows.
  ring(admin.phone, id('a'));
  await admin.page.next('call.incoming');
  await news(admin);
  const before = await sight(admin), heard = [];
  for (const callId of [id('a'), id('f')]) {
    for (const [type, body] of [
      ['call.state', { state: 'active' }], ['call.phoneMic', { muted: false }], ['call.stats', { upLevel: 1, downLevel: 1 }], ['rtc.answer', { sdp: 'x' }], ['rtc.ice', { candidate: {} }],
      ['call.state', { state: 'ended', reason: 'missed' }],
    ]) user.phone.send(type, { callId, ...body });
    heard.push((await news(user)).map(m => ({ ...m, callId: m.callId === callId })));
  }
  assert.deepEqual(heard, Array(2).fill([{ type: 'call.hangup', callId: true, reason: 'error' }]));
  assert.deepEqual(await news(admin), []);
  assert.deepEqual(await sight(admin), before);
});

// The ids are random and long, so this only happens to somebody who wants it to.
test('an SMS with the id that one of another user has', async t => {
  const { server, admin, user } = await openBoth(t);
  const event = incoming({ from: BOTH, text: 'for the admin' });
  await admin.app.sync({ events: [event] });
  assert.equal((await admin.page.sms(event.id)).text, 'for the admin');
  const sent = await sendSms(admin.page, admin.app);
  await news(admin);
  const before = await sight(admin);

  assert.equal((await user.app.sync({ events: [{ ...event, text: 'for somebody' }] })).status, 200, 'or the phone would send it for ever');
  for (const id of [event.id, sent]) {
    user.page.send('sms.send', { id, line: user.app.line, to: '10086', text: '同一个号', age: 0 });
    assert.deepEqual(await user.page.next('sms.rejected'), { type: 'sms.rejected', id, reason: 'id_used' });
  }
  assert.deepEqual((await sight(user)).messages, []);
  assert.deepEqual([await news(admin), await sight(admin)], [[], before]);
  assert.deepEqual((await admin.app.sync()).send.map(one => one.text), ['你好']);
  assert.equal(server.err, '');
});

test('a phone changes hands before it has heard that its missed call is stored', async t => {
  const { server, admin, user } = await openBoth(t);
  miss(admin.phone, id('a'));
  await admin.page.next('calls');
  const token = await pairCaller(server, user.page, admin.phoneId);
  const phone = await openPhone(as(server, undefined, { token }), { id: admin.phoneId, hello: CAN });
  miss(phone, id('a'));
  assert.equal((await phone.next('call.noted')).callId, id('a'), 'or it would tell it for ever');
  miss(phone, id('b'), '95588');
  await phone.next('call.noted');
  assert.deepEqual((await sight(admin)).calls.map(call => call.number), [NUMBER]);
  assert.deepEqual((await sight(user)).calls.map(call => call.number), ['95588']);
  assert.equal(server.err, '');
});

test('two users call at the same moment', async t => {
  const { server, admin, user } = await openBoth(t);
  const both = [admin, user];
  const calls = await Promise.all(both.map(one => call(one)));
  for (const [n, one] of both.entries()) {
    one.page.send('rtc.offer', { callId: calls[n], sdp: `offer ${n}` });
    assert.equal((await one.phone.next('rtc.offer')).sdp, `offer ${n}`);
    one.phone.send('rtc.answer', { callId: calls[n], sdp: `answer ${n}` });
    assert.equal((await one.page.next('rtc.answer')).sdp, `answer ${n}`);
    say(one.phone, calls[n], 'active');
    assert.equal((await one.page.next('call.state')).callId, calls[n]);
    one.page.send('call.start', { number: NUMBER, mode: 'sim' });
    assert.equal((await one.page.next('call.rejected')).reason, 'call_in_progress', 'one at a time for each');
  }
  admin.page.send('call.hangup', { callId: calls[0] });
  await admin.phone.next('call.hangup');
  say(admin.phone, calls[0], 'ended', 'local_hangup');
  await admin.page.next('call.state');
  assert.deepEqual(await news(user), []);
  assert.equal((await sight(user)).call.callId, calls[1]);

  await call(admin);
  server.child.kill('SIGTERM');
  for (const one of both) {
    const { callId, reason } = await one.phone.next('call.hangup');
    assert.equal(reason, 'error');
    say(one.phone, callId, 'ended', 'error');
  }
  assert.equal(await server.exit, 0);
});

test('the limits count for each user', async t => {
  const { admin, user } = await openBoth(t, {}, { LIMITS: '{"smsHour":2}' });
  for (let n = 0; n < 20; n++) {
    say(user.phone, await call(user), 'ended', 'no_answer');
    await user.page.next('call.state');
  }
  user.page.send('call.start', { number: NUMBER, mode: 'sim' });
  assert.equal((await user.page.next('call.rejected')).reason, 'rate_limited');
  await call(admin);
  for (const one of [user, admin]) {
    for (let n = 0; n < 2; n++) await sendSms(one.page, one.app);
    one.page.send('sms.send', { id: randomUUID(), line: one.app.line, to: '10086', text: 'x', age: 0 });
    assert.equal((await one.page.next('sms.rejected')).reason, 'rate_limited');
  }
});

// ---- Bark

test('Bark tells each user about their own, both at the same time', async t => {
  const apple = await Apple.start(t);
  const { server, admin, user } = await openBoth(t, { barkRing: 100 }, apple.env);
  const both = [admin, user];
  for (const [n, one] of both.entries()) {
    one.bark = randomBytes(32).toString('hex');
    one.number = `0105550${n}${n}${n}${n}`;
    one.page.send('bark.set', { token: one.bark, loud: n === 1 });
    assert.equal((await one.page.next('bark')).tail, one.bark.slice(-4));
  }
  const pushes = async (one, right) => (await until(() => apple.got.some(push => push.token === one.bark && right(push.payload)), 'a notification'), apple.got.filter(push => push.token === one.bark).map(push => push.payload));
  for (const one of both) ring(one.phone, id('a'), one.number);
  await Promise.all(both.map(one => one.app.sync({ events: [incoming({ from: one.number })] })));
  for (const [n, one] of both.entries()) {
    await pushes(one, ({ group }) => group === one.number);
    const all = await pushes(one, ({ call: rings }) => rings);
    assert.ok(all.every(({ aps }) => aps.alert.title.endsWith(one.number)));
    assert.equal(all.find(({ call: rings }) => rings).level, ['timeSensitive', 'critical'][n]);
  }
  admin.page.send('call.answer', { callId: id('a') });
  await pushes(admin, payload => payload.delete);
  apple.got = [];
  await pushes(user, ({ call: rings }) => rings);
  await sleep(150);
  assert.deepEqual(apple.got.filter(({ token, payload }) => token !== user.bark || payload.delete), [], 'the other one still rings');
  assert.equal(apple.sessions.length, 1, 'over one connection');

  // Apple does not know the token of one of them any more, and the other one switches it off.
  say(user.phone, id('a'), 'ended', 'rejected');
  await pushes(user, payload => payload.delete);
  apple.answer = ({ token }) => (token === user.bark ? { status: 410, reason: 'Unregistered' } : { status: 200 });
  for (const one of both) await one.app.sync({ events: [incoming()] });
  await until(() => user.page.got('bark').at(-1)?.state === 'token', 'the state');
  assert.deepEqual([(await sight(admin)).bark.state, (await sight(user)).bark.state], ['ok', 'token']);
  admin.page.send('bark.off');
  await settled(admin.page);
  assert.deepEqual([(await sight(admin)).bark.on, (await sight(user)).bark.on], [false, true]);
  assert.ok(![...both.map(one => one.bark), '01055500000'].some(secret => server.out.includes(secret)));
});

// Gives each of them an iPhone with this digit in its token.
async function setBark(...users) {
  for (const [n, one] of users.entries()) one.page.send('bark.set', { token: `${n}`.repeat(64), loud: true });
  await Promise.all(users.map(one => one.page.next('bark')));
}

test('Bark says when somebody has logged in, to the user it is about', async t => {
  const apple = await Apple.start(t);
  const { server, admin, user } = await openBoth(t, {}, apple.env);
  await setBark(admin, user);
  const { ticket } = await user.page.ask('login.ticket'), agent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';
  assert.equal((await login(server, 'wrong')).status, 401);
  assert.equal((await login(server, ticket, { agent })).status, 204);
  assert.equal((await login(server, ticket, { agent })).status, 401);
  const { token, payload } = await apple.next();
  assert.equal(token, '1'.repeat(64));
  assert.ok(payload.aps.alert.title);
  assert.match(JSON.stringify(payload.aps.alert), /Windows · Edge/);
  // Exactly these have got one each.
  const heard = async (wanted, how) => {
    await until(() => apple.got.length >= wanted.length, how);
    await sleep(50);
    assert.equal(apple.got.splice(0).map(push => push.token[0]).sort().join(''), wanted, how);
  };
  await getCookie(server);
  await heard('0', 'with a ticket of ticket.js');
  const given = async one => {
    admin.page.send('user.ticket', { id: one });
    return (await admin.page.next('user.ticket')).ticket;
  };
  await getCookie(server, await given(1));
  await heard('0', 'with one of the admin for themself');
  await getCookie(server, await given(user.id));
  await heard('01', 'with one of the admin for somebody else, which can have been read on its way');

  const old = signedCookie(server);
  await Promise.all(Array.from({ length: 4 }, () => me(server, old)));
  await heard('0', 'with an old cookie, once');
  await me(server, old);
  await openPage(as(server, old));
  await heard('', 'with the same again');
});

test('whoever is locked out has no Bark any more', async t => {
  const apple = await Apple.start(t);
  const { server, admin, user } = await openBoth(t, { barkRing: 100 }, apple.env);
  await setBark(admin, user);
  ring(user.phone, id('a'));
  await apple.next();
  admin.page.send('user.lock', { id: user.id });
  await user.page.closed;
  await sleep(50);
  apple.got = [];
  await user.app.sync({ events: [incoming()] });
  await sleep(250);
  miss(user.phone, id('a'));
  await user.phone.next('call.noted');
  await sleep(50);
  assert.deepEqual(apple.got, []);
  admin.page.send('user.ticket', { id: user.id });
  const back = await openPage(as(server, await getCookie(server, (await admin.page.next('user.ticket')).ticket)));
  const { bark, unread, missed } = await back.next('hello');
  assert.deepEqual([bark.on, bark.tail, unread, missed], [false, '', 1, 1]);
  assert.equal((await sight(admin)).bark.on, true);
});

// ---- phones

test('two users have a code at the same time', async t => {
  const { server, admin, user } = await openBoth(t, {}, { LIMITS: '{"guesses":6}' });
  const [mine, theirs] = [await newCode(admin.page), await newCode(user.page)];
  assert.notEqual(mine, theirs);
  await news(admin);
  const app = new App(server, { lines: [HK] });
  assert.equal((await app.pair(theirs)).status, 200);
  const { devices, paired } = await user.page.next('devices');
  assert.deepEqual(devices.map(device => device.id), [user.app.device.id, paired]);
  assert.deepEqual(await news(admin), []);
  assert.equal(await newCode(admin.page), mine, 'nobody has used that one');
  const next = await newCode(user.page);
  assert.notEqual(next, theirs);
  assert.equal((await new App(server).pair(mine)).status, 200);
  assert.equal((await admin.page.next('devices')).devices.length, 2);

  const last = await newCode(admin.page), wrong = ['00000000', '11111111', '22222222'].find(code => code !== next && code !== last);
  for (let n = 0; n < 6; n++) assert.equal((await new App(server).pair(wrong, { 'X-Forwarded-For': `192.0.2.${n}` })).status, 403);
  for (const code of [next, last]) assert.equal((await new App(server).pair(code)).status, 403, 'too many in all end all codes');
});

test('a code that may be on the screen of a lost device is no good any more', async t => {
  const { server, admin, user } = await openBoth(t);
  const lost = as(server, await getCookie(server, (await user.page.ask('login.ticket')).ticket));
  lost.page = await openPage(lost);
  const { login: id } = await lost.page.next('hello');
  const code = await newCode(lost.page);
  await request(server, 'POST', '/api/logout', { headers: { Cookie: lost.cookie } });
  assert.equal(await newCode(user.page), code, 'whoever logs out has it in hand');

  user.page.send('login.end', { id });
  await flushed(user.page);
  assert.equal(await newCode(user.page), code, 'that one has ended before');
  const next = as(server, await getCookie(server, (await user.page.ask('login.ticket')).ticket));
  next.page = await openPage(next);
  user.page.send('login.end', { id: (await next.page.next('hello')).login });
  await next.page.closed;
  assert.equal((await new App(server).pair(code)).status, 403);

  const last = await newCode(user.page);
  admin.page.send('user.lock', { id: user.id });
  await user.page.closed;
  assert.equal((await new App(server).pair(last)).status, 403);
});

test('a phone that pairs with the code of another user goes over to them', async t => {
  const { server, admin, user } = await openBoth(t);
  await getSms(admin, { text: 'of the admin' });
  const sms = await sendSms(admin.page, admin.app);
  await admin.app.sync();
  await admin.app.sync({ events: [status(sms, 'accepted')] });
  await news(admin);
  const held = admin.app.sync({ wait: 60 });
  await sleep(50);
  const app = new App(server, { phoneId: admin.app.phoneId, lines: [HK] });
  assert.equal((await app.pair(await newCode(user.page))).status, 200);
  assert.deepEqual(await held.then(({ status: code, send }) => [code, send]), [200, []], 'a 401 would make it give up its new token');
  assert.equal((await admin.app.sync()).status, 401);

  assert.equal((await admin.page.sms(sms, 'unknown')).error, 'removed');
  const { devices: [left, ...none] } = await admin.page.next('devices');
  assert.deepEqual([left.id, left.paired, left.online, left.lines.map(({ sub }) => sub), none], [admin.app.device.id, false, false, [CN.sub], []]);
  const { devices, paired } = await user.page.next('devices');
  assert.notEqual(paired, admin.app.device.id);
  assert.deepEqual(devices.find(device => device.id === paired).lines.map(({ sub }) => sub), [HK.sub], 'it is a new one there');
  assert.deepEqual((await sight(user)).messages, []);

  await news(admin);
  const event = incoming({ sub: HK.sub, slot: HK.slot });
  await app.sync({ events: [event] });
  await user.page.sms(event.id);
  assert.deepEqual(await news(admin), []);

  const back = new App(server, { phoneId: admin.app.phoneId });
  assert.equal((await back.pair(await newCode(admin.page))).status, 200);
  assert.equal((await app.sync()).status, 401);
  for (const one of [admin, user]) assert.equal((await sight(one)).devices.filter(device => device.paired).length, 1);
});

test('a daemon that has a token of its own gets in with that only', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const get = (token, phoneId) => connectPhone(as(server, undefined, { token }), phoneId);
  const shown = async () => (await page.next('phones')).phones.map(phone => [phone.id, phone.own]);
  await openPhone(server, { id: 'one-of-the-admin' });
  assert.deepEqual(await shown(), [['one-of-the-admin', false]]);
  const lost = await pairCaller(server, page, 'daemon-of-its-own'), code = await newCode(page);
  const { token } = JSON.parse((await pairs(server, code, 'daemon-of-its-own')).body);
  assert.match(token, /^own\./, 'phone.sh knows it by that');
  for (const wrong of [lost, server.token, 'wrong', `${token}x`, token.slice(0, -1)]) assert.equal((await get(wrong, 'daemon-of-its-own')).status, 401);
  for (const phoneId of ['one-of-the-admin', 'somebody-elses', null]) assert.equal((await get(token, phoneId)).status, 401, `${phoneId}`);
  const phone = await get(token, 'daemon-of-its-own');
  phone.send('phone.hello', { ...CAN, model: 'Own', own: false });
  assert.deepEqual(await shown(), [['one-of-the-admin', false], ['daemon-of-its-own', true]]);

  assert.equal((await pairs(server, code, 'another-daemon')).status, 403, 'the code belongs to the first one');
  const { token: next } = JSON.parse((await pairs(server, code, 'daemon-of-its-own')).body);
  assert.equal((await get(token, 'daemon-of-its-own')).status, 401, 'its answer had got lost');
  assert.equal((await get(next, 'daemon-of-its-own')).ws.readyState, 1);
});

test('pairing a daemon: codes that are wrong and requests that are no use', async t => {
  const server = await startServer(t);
  const from = n => ({ 'X-Forwarded-For': `192.0.2.${n}` });
  assert.equal((await pairs(server, '12345678', 'daemon-of-its-own', from(1))).status, 403, 'nobody has asked for a code');
  const page = await openPage(server), code = await newCode(page);
  for (const phoneId of ['', 'short-1', 'x'.repeat(65), 'with space', 'pünktchen', 5, null, undefined, ['daemon-of-its-own']]) assert.equal((await pairs(server, code, phoneId, from(1))).status, 400, `${phoneId}`);
  for (const body of ['', '{', 'null', '[]', '5']) assert.equal((await request(server, 'POST', '/caller/pair', { headers: from(1), body })).status, 400, body);
  const wrong = code === '00000000' ? '11111111' : '00000000';
  for (const typed of [wrong, undefined, null, {}]) assert.equal((await pairs(server, typed, 'daemon-of-its-own', from(1))).status, 403);
  assert.equal((await new App(server).pair(wrong, from(1))).status, 403);
  const { status: limited, headers } = await pairs(server, code, 'daemon-of-its-own', from(1));
  assert.equal(limited, 429, 'together with those for the app');
  assert.ok(headers['retry-after'] > 500);
  assert.equal((await new App(server).pair(code, from(2))).status, 200);
  assert.equal((await pairs(server, code, 'daemon-of-its-own', from(2))).status, 403, 'one code is good for one');
  assert.equal((await request(server, 'POST', '/caller/pair', { headers: { ...from(3), 'Sec-Fetch-Site': 'cross-site' }, body: '{}' })).status, 403);
});

test('a daemon belongs to the user whose page has shown the code', async t => {
  const { server, admin, user } = await openBoth(t);
  assert.deepEqual((await sight(admin)).phones.map(phone => [phone.id, phone.own]), [[admin.phoneId, false]]);
  assert.deepEqual((await sight(user)).phones.map(phone => [phone.id, phone.own]), [[user.phoneId, true]]);
  assert.equal((await connectPhone(admin, user.phoneId)).status, 401, 'the shared token is for the admin');
  assert.equal((await connectPhone(user, admin.phoneId)).status, 401);

  const token = await pairCaller(server, user.page, admin.phoneId);
  const phone = await openPhone(as(server, undefined, { token }), { id: admin.phoneId, hello: CAN });
  assert.deepEqual((await user.page.next('phones')).phones.map(one => one.id).sort(), [admin.phoneId, user.phoneId].sort());
  assert.deepEqual((await until(() => admin.page.got('phones').at(-1), 'the phone to be gone')).phones, []);
  await admin.phone.closed;
  assert.equal((await connectPhone(admin, admin.phoneId)).status, 401);
  miss(phone, id('a'));
  await user.page.next('calls');
  assert.deepEqual((await sight(admin)).calls, []);
});

test('all pages of a user know which daemons have a token of their own', async t => {
  const { server, admin, user } = await openBoth(t);
  const second = await openPage(user), first = { id: user.phoneId, model: '' }, next = { id: 'another-daemon', model: 'Pixel 10' };
  assert.deepEqual([(await second.next('hello')).callers, (await sight(admin)).callers], [[first], []]);
  const heard = async (pages, callers) => { for (const page of pages) assert.deepEqual((await page.next('callers')).callers, callers); };
  await pairs(server, await newCode(user.page), next.id, {}, next.model);
  await heard([user.page, second], [first, next]);
  await news(admin);

  await pairs(server, await newCode(admin.page), next.id, {}, 'Pixel 11');
  await heard([user.page, second], [first]);
  await heard([admin.page], [{ id: next.id, model: 'Pixel 11' }]);
  await restart(server);
  assert.deepEqual([(await sight(user)).callers, (await sight(admin)).callers], [[first], [{ id: next.id, model: 'Pixel 11' }]]);
  const page = await openPage(admin);
  page.send('caller.remove', { id: next.id });
  await heard([page], []);
});

test('that somebody has paired a daemon is no news for anybody else', async t => {
  const { server, admin, user } = await openBoth(t);
  await pairs(server, await newCode(user.page), 'another-daemon');
  await user.page.next('callers');
  assert.deepEqual(await news(admin), []);
});

test('a daemon that was removed stays outside until it is paired again', async t => {
  const server = await startServer(t);
  const page = await openPage(server), get = token => connectPhone(as(server, undefined, { token }), 'daemon-of-the-admin');
  assert.equal((await get(server.token)).ws.readyState, 1);
  const own = await pairCaller(server, page, 'daemon-of-the-admin');
  page.send('caller.remove', { id: 'daemon-of-the-admin' });
  await flushed(page);
  for (const token of [own, server.token]) assert.equal((await get(token)).status, 401);
  await restart(server);
  for (const token of [own, server.token]) assert.equal((await get(token)).status, 401);
  const next = await pairCaller(server, await openPage(server), 'daemon-of-the-admin');
  assert.equal((await get(next)).ws.readyState, 1);
  for (const token of [own, server.token]) assert.equal((await get(token)).status, 401);
});

test('removing a daemon ends its token and its connection, also during a call', async t => {
  const { server, user } = await openBoth(t, { hangup: 200, phoneWait: 200 });
  const callId = await call(user);
  say(user.phone, callId, 'active');
  await user.page.next('call.state');
  user.page.send('caller.remove', { id: user.phoneId });
  await user.phone.closed;
  assert.deepEqual(user.phone.got('call.hangup').map(m => m.callId), [callId], 'the call does not go on by itself');
  assert.deepEqual((await user.page.next('phones')).phones, []);
  assert.equal((await user.page.next('call.state')).state, 'ended');
  assert.equal((await connectPhone(user, user.phoneId)).status, 401);
  assert.equal((await user.app.sync()).status, 200, 'the app has nothing to do with it');
  user.token = await pairCaller(server, user.page, user.phoneId);
  const back = await openPhone(user, { id: user.phoneId });
  assert.equal((await user.page.next('phones')).phones.length, 1);
  await flushed(back);
  assert.deepEqual([back.inbox.filter(m => m.type !== 'call.hangup'), (await sight(user)).calls.length, server.err], [[], 1, '']);
});

// ---- the call program of the app. The daemons above are those from before 3.0.

const knock = (server, token, phoneId = null) => connectPhone(as(server, undefined, { token }), phoneId);
// As somebody that call() can be asked for: the only phone of theirs is this one.
async function withProgram(t, timers) {
  const server = await startServer(t, timers), { page, app } = await openApp(server);
  const user = as(server, server.cookie, { page, app, phone: await openProgram(app) });
  assert.deepEqual((await page.next('phones')).phones.map(phone => phone.id), [app.device.id]);
  return { server, user, page, app, program: user.phone };
}
const openProgram = (app, hello) => openPhone(as(app.server, undefined, { token: app.token }), { id: null, hello: { ...CAN, version: '3.0', ...hello } });

test('a call program comes with the token of its phone, and has the id of that', async t => {
  const { server, page, app, program } = await withProgram(t);
  const { id } = app.device, other = await pairApp(server, page);
  const { phones: [shown, ...none] } = await (await openPage(server)).next('hello');
  assert.deepEqual([shown.id, shown.own, shown.version, none], [id, true, '3.0', []]);

  const secret = app.token.split('.')[1], wrong = [`${id}.${other.token.split('.')[1]}`, `${other.device.id}.${secret}`, `${'x'.repeat(12)}.${secret}`, `${app.token}x`, app.token.slice(0, -1), `${id}.`, id, secret, `own.${secret}`];
  for (const token of wrong) for (const phoneId of [null, id]) assert.equal((await knock(server, token, phoneId)).status, 401);
  for (let n = 0; n < 40; n++) assert.equal((await knock(server, wrong[0])).status, 401, 'nothing slow is hashed for it');
  assert.equal((await connectPhone(server)).ws.readyState, 1, 'so nobody at the same address is kept out');

  const again = await knock(server, app.token, 'phone-of-somebody-else');
  assert.equal(await program.closed, 4000);
  again.send('phone.hello', { ...CAN, model: 'Again' });
  assert.deepEqual((await until(() => page.got('phones').find(({ phones }) => phones.length), 'the phone')).phones.map(phone => [phone.id, phone.model]), [[id, 'Again']]);
  await restart(server);
  assert.equal((await knock(server, app.token)).ws.readyState, 1);
});

test('a phone that is removed takes its call program with it, also during a call', async t => {
  const { server, user, page, app, program } = await withProgram(t, { hangup: 200, phoneWait: 200 });
  const callId = await call(user), held = app.sync({ wait: 60 });
  say(program, callId, 'active');
  await page.next('call.state');
  page.send('caller.remove', { id: app.device.id });
  await flushed(page);
  assert.equal(program.ws.readyState, 1, 'that is about the others');
  page.inbox = [];
  page.send('device.remove', { id: app.device.id });
  assert.equal(await program.closed, 4001);
  assert.deepEqual(program.got('call.hangup').map(m => [m.callId, m.reason]), [[callId, 'error']], 'the call does not go on by itself');
  assert.equal((await held).status, 401);
  assert.equal((await page.next('call.state')).state, 'ended');
  assert.deepEqual(page.inbox.filter(({ type }) => ['phones', 'devices'].includes(type)).map(m => (m.phones ?? m.devices.filter(one => one.paired)).length), [0, 0]);
  assert.deepEqual(page.inbox.map(({ type }) => type).slice(0, 2), ['phones', 'devices'], 'it never looks like a call program without a phone');
  assert.deepEqual([(await knock(server, app.token)).status, (await app.sync()).status, server.err], [401, 401, '']);
});

test('a phone that is paired again: its call program is out until it has the new token', async t => {
  const { server, page, app, program } = await withProgram(t, { hangup: 200 });
  const old = app.token, code = await newCode(page), held = app.sync({ wait: 60 });
  ring(program, id('a'));
  assert.equal((await page.next('call.incoming')).call.callId, id('a'));
  assert.equal((await app.pair(code)).status, 200);
  assert.equal(await program.closed, 4001);
  assert.deepEqual(program.got('call.hangup').map(m => m.reason), ['error'], 'which is no declining: it rings on');
  assert.equal((await held).status, 200);
  assert.equal((await knock(server, old)).status, 401);

  const lost = app.token;
  assert.equal((await app.pair(code)).status, 200, 'its answer had got lost');
  assert.equal((await knock(server, lost)).status, 401);
  const back = await openProgram(app);
  ring(back, id('b'));
  assert.equal((await page.next('call.incoming')).call.callId, id('b'));
  assert.deepEqual((await page.next('phones')).phones, []);
  assert.deepEqual((await page.next('phones')).phones.map(phone => phone.id), [app.device.id]);
  say(back, id('b'), 'ended', 'taken');
  await until(() => page.got('calls').at(-1)?.calls[0]?.reason === 'taken', 'the call');
  assert.equal((await sight(server)).calls.length, 1, 'it was one call');
});

test('a call program belongs to the user of its phone, also when that changes hands', async t => {
  const { server, admin, user } = await openBoth(t);
  const program = await openProgram(user.app), ids = async one => (await sight(one)).phones.map(phone => phone.id).sort();
  await user.page.next('phones');
  assert.deepEqual([await ids(user), await ids(admin)], [[user.app.device.id, user.phoneId].sort(), [admin.phoneId]]);
  assert.deepEqual(await news(admin), []);

  const app = new App(server, { phoneId: user.app.phoneId });
  await app.pair(await newCode(admin.page));
  assert.equal(await program.closed, 4001);
  assert.equal((await knock(server, user.app.token)).status, 401);
  const next = await openProgram(app), [now] = app.token.split('.');
  await flushed(next);
  assert.notEqual(now, user.app.device.id);
  assert.deepEqual([await ids(user), await ids(admin)], [[user.phoneId], [admin.phoneId, now].sort()]);
  await news(user);
  miss(next, id('a'));
  await admin.page.next('calls');
  assert.deepEqual(await news(user), []);
});

test('the call program of somebody who is locked out goes on like all their phones, and ends when they are removed', async t => {
  const { server, admin, user } = await openBoth(t, { hangup: 300 });
  const program = await openProgram(user.app), held = user.app.sync({ wait: 60 });
  await user.page.next('phones');
  admin.page.send('user.lock', { id: user.id });
  await user.page.closed;
  await flushed(program);
  assert.deepEqual([program, user.phone].map(({ ws }) => ws.readyState), [1, 1]);
  const again = await openProgram(user.app);
  assert.equal(await program.closed, 4000);
  miss(again, id('a'));
  await again.next('call.noted');

  admin.page.send('user.ticket', { id: user.id });
  user.cookie = await getCookie(server, (await admin.page.next('user.ticket')).ticket);
  user.page = await openPage(user);
  const { phones, missed } = await user.page.next('hello');
  assert.deepEqual([phones.map(phone => phone.id).sort(), missed], [[user.app.device.id, user.phoneId].sort(), 1]);

  // The call takes a while to end, and nobody gets in again in the meantime.
  user.page.send('call.start', { number: NUMBER, mode: 'sim', phone: user.app.device.id, sim: SIM.id });
  await again.next('call.start');
  remove(admin.page, user.id);
  await again.next('call.hangup');
  assert.deepEqual([(await knock(server, user.app.token)).status, (await user.app.sync()).status, (await connectPhone(user, user.phoneId)).status], [401, 401, 401]);
  assert.deepEqual(await Promise.all([again.closed, user.phone.closed]), [1001, 1001]);
  await held;
  assert.equal((await knock(server, user.app.token)).status, 401);
  assert.equal(server.err, '');
});

test('the daemons from before 3.0 go on beside it', async t => {
  const { server, page, app } = await withProgram(t);
  const shared = await openPhone(server, { id: 'one-of-the-admin' }), token = await pairCaller(server, page, 'daemon-of-its-own');
  const own = await openPhone(as(server, undefined, { token }), { id: 'daemon-of-its-own' });
  const shown = async () => (await sight(server)).phones.map(phone => [phone.id, phone.own]).sort();
  const all = [['one-of-the-admin', false], ['daemon-of-its-own', true], [app.device.id, true]].sort();
  await Promise.all([shared, own].map(flushed));
  assert.deepEqual(await shown(), all);

  page.send('device.remove', { id: 'daemon-of-its-own' });
  assert.equal((await app.pair(await newCode(page))).status, 200);
  await flushed(page);
  assert.deepEqual([shared, own].map(({ ws }) => ws.readyState), [1, 1]);
  await restart(server);
  const back = [await openProgram(app), await openPhone(server, { id: 'one-of-the-admin' }), await openPhone(as(server, undefined, { token }), { id: 'daemon-of-its-own' })];
  await Promise.all(back.map(flushed));
  assert.deepEqual(await shown(), all);
});

test('the log of all this holds no ticket, cookie, token, name or number', async t => {
  const { server, admin, user } = await openBoth(t);
  const secrets = [admin, user].flatMap(one => [one.cookie.split('=')[1], one.cookie.split('.')[1], one.token, one.app.token.split('.')[1]]);
  admin.page.send('user.add', { name: '机密的名字' });
  const { id: gone, ticket } = await admin.page.next('user.ticket');
  admin.page.send('user.name', { id: gone, name: '也是机密' });
  admin.page.send('user.add', { name: '机密'.repeat(20) });
  const { ticket: own } = await user.page.ask('login.ticket'), code = await newCode(user.page);
  for (const typed of [own, own, `${own}机密`]) await login(server, typed, { nonce: 'nonce-of-this-page' });
  await getCookie(server, ticket);
  await pairs(server, code, 'phone-of-somebody');
  await getSms(user, { text: '机密' });
  say(user.phone, await call(user), 'active');
  await openProgram(user.app);
  await knock(server, `${user.app.token.slice(0, -1)}_`);
  ring(admin.phone, id('a'));
  await admin.page.next('call.incoming');
  for (const type of ['user.lock', 'user.remove']) for (const one of [gone, user.id]) admin.page.send(type, { id: one });
  await user.page.closed;
  await flushed(admin.page);
  const log = server.out + server.err;
  for (const secret of [...secrets, ...[ticket, own].flatMap(one => [one, one.replaceAll('-', '')]), 'nonce-of-this-page', '机密', '小明', NUMBER, BOTH.slice(3), code]) assert.ok(!log.includes(secret), secret);
});
