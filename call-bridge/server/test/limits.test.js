// How much of the server one user can take up. All of it is more than anybody needs, but without it one could stop the server for the others.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { App, CN, incoming, openApp, pairApp, status } from './app.js';
import { Apple } from './apple.js';
import { addUser, as, getCookie, ID, me, NUMBER, openPage, openPhone, PHONE, request, restart, sleep, startCall, startPair, startServer, until } from './helpers.js';

const limits = values => ({ LIMITS: JSON.stringify(values) });
const newTicket = async page => (await page.ask('login.ticket')).ticket;
const newCode = async page => (await page.ask('device.code')).code;
const report = (app, ...events) => app.sync({ events }).then(({ status: code }) => code);
const miss = (phone, callId) => phone.send('call.missed', { callId, number: NUMBER, sim: null, at: Date.now() });
const callId = n => n.toString(16).padStart(32, '0');
const memory = ({ child }) => execFileSync('ps', ['-o', 'rss=', '-p', `${child.pid}`]) / 1024; // MB

function rows(server, query) {
  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  try {
    return db.prepare(query).all().map(row => Object.values(row).join(' '));
  } finally {
    db.close();
  }
}

// Whether the server takes this phone's report in the end.
async function taken(app, make = () => []) {
  for (let n = 0; n < 100; n++) {
    if (await report(app, ...make()) === 200) return true;
    await sleep(50);
  }
  return false;
}

// As if this phone had reported that many.
function fill(server, { id }, count) {
  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  try {
    db.exec(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${count})
      INSERT INTO message (id, device_id, dir, thread, address, text, at, stored_at, parts) SELECT 'id' || n, '${id}', 'in', '95588', '95588', 'x', 1, 1, 1 FROM c`);
  } finally {
    db.close();
  }
}

test('whoever goes on asking and takes no answer is cut off', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  await report(app, ...Array.from({ length: 8 }, () => incoming({ text: '长'.repeat(30_000) })));
  const other = as(server, await getCookie(server, await newTicket(page))), before = memory(server);
  const isHere = () => page.got('logins').at(-1)?.logins.at(-1).online;
  for (const [ask, times] of [[one => one.send('sms.messages', { thread: '95588' }), 400], [one => one.ws.ping('x'.repeat(125)), 200_000]]) {
    const silent = await openPage(other);
    await until(isHere, 'the other page');
    silent.ws.pause();
    for (let n = 0; n < times; n++) ask(silent);
    await until(() => !isHere(), 'its end');
    assert.ok(memory(server) - before < 200, `${Math.round(memory(server) - before)} MB more`);
    silent.ws.terminate();
  }
  assert.equal((await page.ask('sms.messages', { thread: '95588' })).messages.length, 8, 'the others go on');
});

test('messages: too many in a minute, from the pages or from the call programs', async t => {
  const { server, page, phone } = await startPair(t, {}, limits({ messages: 20 }));
  const second = await openPage(server);
  page.send('user.add', { name: '小明' });
  const user = as(server, await getCookie(server, (await page.next('user.ticket')).ticket)), theirs = await openPage(user);
  for (let n = 1; n < 20; n++) page.send('ping');
  await until(() => page.got('pong').length === 19, 'the answers');
  for (let n = 0; n < 5; n++) second.send('ping');
  assert.equal(await second.closed, 1006, 'all pages together');
  assert.deepEqual([second.got('pong'), server.out.match(/用户 1 的网页发来的消息太多/g).length], [[], 1]);
  const back = await openPage(server);
  assert.ok(await back.next('hello'), 'it hears what is new, but may not say anything yet');

  for (let n = 1; n < 20; n++) phone.send('phone.hello', { ...PHONE, version: `${n}` });
  await until(() => back.got('phones').length === 19, 'the phone');
  phone.send('phone.hello', PHONE);
  assert.equal(await phone.closed, 1006);
  assert.match(server.out, /用户 1 的手机发来的消息太多/);
  await theirs.ask('login.ticket');
});

test('work: nobody keeps the server busy all the time', async t => {
  const server = await startServer(t, {}, limits({ work: 200 }));
  const { page, app } = await openApp(server), { page: theirs } = await openApp(await addUser(server, page));
  fill(server, app.device, 50_000); // it takes the server a moment to go through these
  for (let n = 0; n < 1000; n++) page.send('sms.threads');
  assert.equal(await page.closed, 1006);
  assert.equal(server.out.match(/用户 1 的网页占用服务器太久/g).length, 1);
  const { status: code, headers } = await app.sync();
  assert.deepEqual([code, headers['retry-after']], [429, '5']);
  assert.equal(await (await openPage(server)).closed, 1006);
  await theirs.ask('login.ticket');
  assert.ok(await taken(app), 'what has been used runs off');
});

test('pages: the oldest one goes, but not the one with the call', async t => {
  const { server, page, phone } = await startPair(t, {}, limits({ pages: 3 }));
  const call = await startCall(page, phone);
  const [second, third, fourth] = [await openPage(server), await openPage(server), await openPage(server)];
  assert.equal(await second.closed, 1006);
  phone.send('call.state', { callId: call.callId, state: 'active' });
  for (const one of [page, third, fourth]) assert.equal((await one.next('call.state')).state, 'active');
  const fifth = await openPage(server);
  assert.equal(await third.closed, 1006);
  phone.send('call.state', { callId: call.callId, state: 'ended', reason: 'remote_hangup' });
  await fifth.next('call.state');
  await openPage(server);
  assert.equal(await page.closed, 1006, 'the call is over');
});

test('logins: the one goes that has not been here for the longest', async t => {
  const server = await startServer(t, {}, limits({ logins: 3 }));
  const page = await openPage(server), user = await addUser(server, page), theirs = await openPage(user);
  const cookies = [];
  for (let n = 0; n < 3; n++) {
    await sleep(5);
    cookies.push(await getCookie(server, await newTicket(theirs)));
  }
  const get = () => Promise.all([user.cookie, ...cookies].map(cookie => me(server, cookie).then(({ status: code }) => code)));
  assert.deepEqual(await get(), [204, 401, 204, 204], 'the first one is older, but it is open');
  await sleep(5);
  assert.equal((await me(server, cookies[1])).status, 204);
  cookies.push(await getCookie(server, await newTicket(theirs)));
  assert.deepEqual(await get(), [204, 401, 204, 401, 204]);
  const count = () => rows(server, 'SELECT user, count(secret), count(*) FROM login GROUP BY user');
  assert.deepEqual(count(), ['1 1 1', '2 3 4'], 'what has ended is deleted with the next login');
  assert.equal((await me(server)).status, 204, 'the admin has their own three');

  for (let n = 0; n < 4; n++) await getCookie(server, await newTicket(page));
  assert.deepEqual(count(), ['1 3 5', '2 3 4'], 'those of the admin stay, because a cookie from the time of the access code would make them again');
});

test('phones: another one is refused, and one that is here can be paired again', async t => {
  const server = await startServer(t, {}, limits({ phones: 2 }));
  const page = await openPage(server), user = await addUser(server, page), theirs = await openPage(user);
  await page.next('hello');
  const app = await pairApp(server, page), second = await pairApp(server, page), third = await pairApp(user, theirs);
  page.send('device.remove', { id: second.device.id });
  assert.equal((await new App(server).pair(await newCode(page))).status, 507, 'one that has been removed still explains old SMS');
  const moving = new App(server, { phoneId: third.phoneId });
  assert.equal((await moving.pair(await newCode(page))).status, 507);
  assert.equal((await third.sync()).status, 200, 'it has not been taken away from the other user');
  for (const { phoneId } of [app, second]) assert.equal((await new App(server, { phoneId }).pair(await newCode(page))).status, 200);
  assert.equal((await new App(server).pair(await newCode(theirs))).status, 200);
  assert.deepEqual(rows(server, 'SELECT user, count(*) FROM device GROUP BY user'), ['1 2', '2 2']);

  const pair = async (phoneId, from = page) => (await request(server, 'POST', '/caller/pair', { body: JSON.stringify({ code: await newCode(from), phoneId }) })).status;
  assert.deepEqual([await pair('daemon-1'), await pair('daemon-2'), await pair('daemon-3'), await pair('daemon-3', theirs), await pair('daemon-3'), await pair('daemon-1')], [200, 200, 507, 200, 507, 200]);
});

test('lines: what a phone says beyond that is left out, and its SMS come in all the same', async t => {
  const server = await startServer(t, {}, limits({ lines: 3 }));
  const lines = (...subs) => subs.map(sub => ({ ...CN, sub }));
  const { page, app } = await openApp(server, { lines: lines(1, 2, 3, 4) });
  assert.deepEqual(app.device.lines.map(({ sub }) => sub), [1, 2, 3]);
  const shown = async () => (await page.next('devices')).devices[0].lines.map(({ sub, active }) => [sub, active]);
  app.phone.lines = lines(5, 2);
  await app.sync();
  assert.deepEqual(await shown(), [[1, false], [2, true], [3, false]], 'one that is known counts again');
  const [known, unknown] = [incoming({ sub: 3 }), incoming({ sub: 6 })];
  assert.equal(await report(app, known, unknown), 200);
  assert.deepEqual([(await page.sms(known.id)).line, (await page.sms(unknown.id)).line], [app.device.lines[2].id, null]);
  const second = await pairApp(server, page, { lines: lines(7) });
  assert.equal(second.device.lines.length, 1, 'each phone has its own');
});

test('calls: only the newest are kept', async t => {
  const { server, page, phone } = await startPair(t, {}, limits({ calls: 5 }));
  for (let n = 1; n <= 101; n++) miss(phone, callId(n));
  await until(() => phone.got('call.noted').length === 101, 'the phone to be told');
  assert.deepEqual(rows(server, 'SELECT seq FROM call ORDER BY seq'), ['96', '97', '98', '99', '100', '101']);
  const { calls, missed } = (await (await openPage(server)).next('hello'));
  assert.deepEqual([calls.map(({ seq }) => seq), missed], [[101, 100, 99, 98, 97, 96], 6]);
  await until(() => page.got('calls').length === 101, 'the pages to be told');
});

test('SMS: none comes in without room, and everything else goes on', async t => {
  const server = await startServer(t, { recount: 2000 }, limits({ stored: 1000 }));
  const { page, app } = await openApp(server);
  const user = await addUser(server, page), theirs = await openPage(user), other = await pairApp(user, theirs);
  const sms = () => incoming({ text: 'x'.repeat(100) }), first = sms(), sent = 'x'.repeat(16); // each takes up 420
  assert.deepEqual([await report(app, first), await report(app, sms(), sms())], [200, 200]);
  assert.equal(await report(app, sms()), 413);
  assert.equal(await report(app, status(sent, 'sent'), sms()), 413, 'all or nothing: the app sends each of them alone then');
  assert.deepEqual([await report(app, status(sent, 'sent')), await report(app, first), await report(app, { type: 'sms.received', id: 5 })], [200, 200, 200]);
  assert.equal(await report(other, sms()), 200, 'another user has room of their own');
  page.send('sms.send', { id: randomUUID(), line: app.line, to: '13800138000', text: '你好', age: 0 });
  assert.equal((await page.next('sms.rejected')).reason, 'rate_limited');

  const again = await restart(server);
  server.out = again.out;
  assert.equal(await report(app, sms()), 413, 'it counts what is in the database');
  const back = await openPage(server);
  assert.deepEqual((await back.ask('sms.messages', { thread: '95588' })).messages.length, 3);
  back.send('sms.delete', { thread: '95588', upTo: 99 });
  await back.next('sms');
  assert.equal(await report(app, sms()), 413, 'it does not count all the time');
  assert.ok(await taken(app, () => [sms()]), 'but now and then');
  assert.match(again.out, /用户 1 的短信占满了/);
});

test('an answer to a page has as many SMS as fit, and the page can ask for the rest', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const long = (n, from = '95588') => incoming({ from, text: `${n}`.padEnd(40_000, '长') });
  for (const at of [0, 4, 8]) await report(app, ...[0, 1, 2, 3].map(n => long(at + n)));
  const got = [];
  for (let before; ;) {
    const { messages, more } = await page.ask('sms.messages', { thread: '95588', before });
    got.push(messages.map(({ text }) => parseInt(text)));
    before = messages.at(-1).seq;
    if (!more) break;
  }
  assert.deepEqual(got, [[11, 10, 9, 8, 7, 6], [5, 4, 3, 2, 1, 0]]);

  for (const at of [0, 4]) await report(app, ...[0, 1, 2, 3].map(n => long(at + n, `1069${at + n}`)));
  const first = await page.ask('sms.threads');
  assert.deepEqual([first.threads.map(({ key }) => key), first.more], [['10697', '10696', '10695', '10694', '10693', '10692'], true]);
  const rest = await page.ask('sms.threads', { before: first.threads.at(-1).last.seq });
  assert.deepEqual([rest.threads.map(({ key }) => key), rest.more], [['10691', '10690', '95588'], false]);
});

test('requests of the app: how many at the same time, in a minute, and with how much in them', async t => {
  const server = await startServer(t, {}, limits({ bodies: 2, syncs: 12, allSyncs: 20 }));
  const { page, app } = await openApp(server);
  const second = await pairApp(server, page);
  const holdBack = () => {
    const headers = { Authorization: `Bearer ${app.token}`, 'Content-Length': 100 };
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/device/sync', agent: false, headers }).on('error', () => {});
    req.write('{');
    return req;
  };
  const held = [holdBack(), holdBack()];
  await sleep(100);
  for (const one of [app, second]) {
    const { status: code, headers } = await one.sync();
    assert.deepEqual([code, headers['retry-after']], [429, '5']);
  }
  held.forEach(req => req.destroy());
  await sleep(100);
  assert.deepEqual([await report(app, ...Array(100).fill({})), await report(app, ...Array(101).fill({}))], [200, 413]);
  for (let n = 4; n < 12; n++) assert.equal(await report(app), 200);
  assert.equal(await report(app), 429, 'this phone alone');
  for (let n = 12; n < 20; n++) assert.equal(await report(second), 200);
  assert.equal(await report(second), 429, 'all phones together');
});

test('what a call program says of itself has an end, and so has the way to a page', async t => {
  const { server, page, phone } = await startPair(t);
  const long = 'x'.repeat(300), sim = { id: 2, slot: 0, label: long, number: long, country: long };
  phone.send('phone.hello', { model: long, version: long, sims: Array(40).fill(sim), can: ['incoming', ...Array(60).fill(long)] });
  const short = long.slice(0, 100), { phones: [shown] } = await page.next('phones');
  assert.deepEqual(shown, { id: ID, model: short, version: short, sims: Array(10).fill({ ...sim, label: short, number: short, country: short }), busy: false, can: ['incoming', ...Array(19).fill(short)], own: false });

  const ring = to => to.send('call.incoming', { callId: callId(1), number: NUMBER, sim: 2, at: Date.now() });
  ring(phone);
  page.send('call.answer', { callId: (await page.next('call.incoming')).call.callId });
  page.send('rtc.offer', { callId: callId(1), sdp: 'x' });
  for (let n = 0; n < 150; n++) page.send('rtc.ice', { callId: callId(1), candidate: { n } });
  await until(() => phone.got('rtc.ice').length === 150, 'all of them');
  const back = await openPhone(server);
  ring(back);
  await until(() => back.got('rtc.ice').length === 100, 'the first hundred');
  page.send('call.phoneMic', { callId: callId(1), muted: true });
  await back.next('call.phoneMic');
  assert.deepEqual([back.got('rtc.offer').length, back.got('rtc.ice').length], [1, 100]);
});

test('notifications about SMS: not more than Apple would take, and calls always', async t => {
  const apple = await Apple.start(t);
  const server = await startServer(t, {}, { ...apple.env, ...limits({ pushes: 3 }) });
  const { page, app } = await openApp(server);
  page.send('bark.set', { token: randomBytes(32).toString('hex'), loud: false });
  await page.next('bark');
  assert.equal(await report(app, ...[1, 2, 3, 4, 5].map(n => incoming({ text: `${n}` }))), 200);
  miss(await openPhone(server), callId(1));
  await until(() => apple.got.length === 4, 'the notifications');
  await sleep(100);
  assert.deepEqual(apple.got.map(({ payload: { aps: { alert } } }) => alert.body).sort(), ['1', '2', '3', undefined]);
  assert.match(server.out, /短信通知太多/);
});
