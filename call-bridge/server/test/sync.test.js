import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HK, incoming, openApp, pairApp, sendSms, status } from './app.js';
import { openPage, request, sleep, startServer, stateDir, until } from './helpers.js';

const texts = async (page, thread) => (await page.ask('sms.messages', { thread })).messages.map(m => m.text);

test('an SMS is on the page once, however often it is uploaded', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const second = await openPage(server);
  const event = incoming({ from: '+8613800138000', text: '你好 😀' });
  assert.deepEqual((await app.sync({ events: [event] })).send, []);
  const { seq, storedAt, thread, unread, seen, type, ...shown } = await page.sms(event.id);
  assert.deepEqual(shown, { id: event.id, dir: 'in', address: '+8613800138000', text: '你好 😀', device: app.device.id, line: app.line, at: event.at, sentAt: event.sentAt, state: null, handedAt: null, error: '', read: 0 });
  assert.deepEqual([thread.key, thread.last.text, thread.lastIn, unread, seen], ['+8613800138000', '你好 😀', seq, 1, 0]);
  assert.equal((await second.sms(event.id)).text, '你好 😀');
  // The answer was lost, and two loops of the app upload the same.
  await Promise.all([app.sync({ events: [event] }), app.sync({ events: [event] })]);
  assert.deepEqual(await texts(page, '+8613800138000'), ['你好 😀']);
  assert.equal(page.got('sms').length, 0, 'told once');
});

test('what was confirmed is still there after kill -9', async t => {
  const STATE_DIRECTORY = stateDir();
  const server = await startServer(t, {}, { STATE_DIRECTORY });
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  const { send } = await app.sync({ events: [incoming()] });
  assert.equal(send[0].id, id);
  server.child.kill('SIGKILL');
  await server.exit;

  const again = await startServer(t, {}, server.env);
  again.cookie = server.cookie;
  app.server = again;
  const back = await openPage(again);
  const { unread, devices } = await back.next('hello');
  assert.deepEqual([unread, devices[0].model, devices[0].online], [1, 'Fake 1', false]);
  const { messages: [sms] } = await back.ask('sms.messages', { thread: '+8613800138000' });
  assert.ok(sms.handedAt, 'the server still knows that the phone may have it');
  assert.equal((await app.sync()).send[0].id, id, 'offered until reported');
});

test('no SMS is refused for an odd field, and none holds up the others', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const id = () => randomUUID();
  const odd = [
    { type: 'sms.received', id: id() }, incoming({ from: null, text: 5, at: 'x', sentAt: {}, sub: '2', slot: {} }), incoming({ at: 2 ** 60, sub: 2 ** 40 }), incoming({ at: -5, sentAt: 0, sub: -1 }),
    incoming({ at: 1.5, from: 'x'.repeat(5000), text: 'a\0b' }), incoming({ sub: 77, slot: 1, text: 'x\ud83d' }), incoming({ text: '长'.repeat(50_000) }), incoming({ sub: true, at: true, text: '' }),
    incoming({ from: '\u200b' }),
  ];
  const useless = [null, 5, 'x', [], {}, { type: 'sms.received' }, incoming({ id: 5 }), incoming({ id: 'short' }), incoming({ id: `${id()}'; --` }), { type: 'later.kind', id: id() },
    status(id(), 'sent'), status(id()), { type: 'sms.status', id: id(), state: {} }, { type: '__proto__', id: id() }, { type: { toString: 5 }, id: id() }];
  const good = incoming({ from: 'last', text: 'good' });
  assert.equal((await app.sync({ events: [...odd, ...useless, good] })).status, 200);
  assert.equal((await page.sms(good.id)).text, 'good');
  assert.equal((await (await openPage(server)).next('hello')).unread, odd.length + 1);
  const { threads } = await page.ask('sms.threads');
  assert.ok(threads.every(({ key }) => key), 'a sender that cannot be seen gets a thread with a name');
  const all = [];
  for (const { key } of threads) all.push(...(await page.ask('sms.messages', { thread: key })).messages);
  assert.equal(all.length, odd.length + 1, 'and all of them can be read again');
  for (const sms of all) assert.ok(Math.abs(sms.at - Date.now()) < 5000 && (sms.sentAt === null || Math.abs(sms.sentAt - Date.now()) < 9000), 'a time that cannot be right is replaced');
  assert.ok(all.some(m => m.text === 'ab'), 'text behind a NUL is not lost');
  assert.equal(server.err, '');
  assert.match(server.out, /忽略了手机报告的一件事 later\.kind/);
});

test('what a sender has put in that means nothing is left out', async t => {
  const { page, app } = await openApp(await startServer(t));
  const emoji = '👨\u200d👩\u200d👧 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}'; // a family and the flag of England
  for (const [sent, shown] of [['\x01您好', '您好'], ['\ufeff\u200b 一\r\n二\n\r三\r四\x7f\n\r', '一\n二\n三\n四'], [`a\tb\n\n${emoji}`, `a\tb\n\n${emoji}`], [' \x01 ', '']]) {
    const event = incoming({ text: sent });
    await app.sync({ events: [event] });
    assert.equal((await page.sms(event.id)).text, shown);
  }
});

test('more events than agreed on are all stored', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  await app.sync({ events: Array.from({ length: 45 }, (_, n) => incoming({ text: `${n}` })) });
  const first = await page.ask('sms.messages', { thread: '95588' });
  assert.deepEqual([first.messages.length, first.more], [45, false]);
  assert.deepEqual(first.messages.map(m => m.text), Array.from({ length: 45 }, (_, n) => `${44 - n}`), 'in the order of the phone, newest first');
});

test('an error while telling the pages does not reach the phone', async t => {
  const server = await startServer(t);
  const { app } = await openApp(server);
  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  db.exec("UPDATE device SET problems = 'no JSON'");
  db.close();
  app.phone = null;
  assert.deepEqual(await app.sync({ wait: 0.2 }).then(({ status: code, send }) => [code, send]), [200, []]);
  assert.equal((await app.sync({ events: [incoming()] })).status, 200);
  assert.match(server.err, /^出错 SyntaxError .*phones\.js/);
});

test('an SMS that cannot be stored is not confirmed, and the server goes on', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const other = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  other.exec('BEGIN IMMEDIATE'); // as good as a disk that is full
  const event = incoming();
  assert.equal((await app.sync({ events: [event] })).status, 500);
  assert.match(server.err, /^出错 database is locked .*store\.js/);
  assert.ok(!server.err.includes('95588') && !server.err.includes('123456'));
  assert.equal(page.got('sms').length, 0, 'and the page has heard nothing of it');
  other.exec('ROLLBACK');
  other.close();
  assert.equal((await app.sync({ events: [event] })).status, 200);
  await page.sms(event.id);
});

test('a request is held until there is something to send, or its time is over', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const asked = performance.now();
  assert.deepEqual((await app.sync({ wait: 0.3 })).send, []);
  assert.ok(performance.now() - asked > 290);

  const poll = app.sync({ wait: 60 });
  await sleep(100);
  const id = await sendSms(page, app, { to: '138 0013 8000', text: '测试' });
  assert.deepEqual(await poll.then(({ send }) => send), [{ id, sub: 2, to: '+8613800138000', text: '测试', expired: false }]);
  assert.ok((await page.sms(id)).handedAt, 'the page knows that it is with the phone now');
  const late = performance.now();
  await app.sync({ wait: 60, events: [status(id, 'accepted')] });
  assert.ok(performance.now() - late < 1000, 'reports are answered at once');
  assert.equal((await page.sms(id)).state, 'accepted');
  assert.deepEqual((await app.sync({ wait: 0.3 })).send, [], 'not offered again after a report');
});

test('a newer request takes the place of the older one, and the end of that one does not matter', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const older = app.sync({ wait: 60 });
  await sleep(100);
  const newer = app.sync({ wait: 60 });
  assert.deepEqual((await older).send, []);
  await sleep(50);
  assert.deepEqual((await app.sync({ wait: 0 })).send, []);
  const id = await sendSms(page, app);
  assert.equal((await newer).send[0]?.id, id, 'the upload in between has not ended it');
});

test('a phone is online for a while after its last request, and what it does not fetch does not go out', async t => {
  const server = await startServer(t, { offline: 500, unfetched: 300, sweep: 50 });
  const { page, app } = await openApp(server);
  const poll = app.sync({ wait: 60 });
  await sleep(100);
  poll.gone();
  await sleep(50);
  const id = await sendSms(page, app);
  const sms = await page.sms(id, 'failed');
  assert.deepEqual([sms.error, sms.handedAt], ['phone_offline', null]);
  assert.deepEqual((await app.sync()).send, [], 'and it is never offered after that');
  await until(() => page.got('devices').some(m => !m.devices[0].online), 'offline');
});

test('an answer that got lost is repeated, a report that got lost too, and states never go back', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  assert.equal((await app.sync()).send.length, 1);
  assert.equal((await app.sync()).send.length, 1);
  const states = [];
  for (const [state, error] of [['accepted'], ['accepted'], ['unknown', 'no_result'], ['sent'], ['unknown'], ['accepted'], ['failed', 'rejected:1'], ['delivered'], ['sent'], ['queued']]) {
    assert.deepEqual((await app.sync({ events: [status(id, state, error)] })).send, []);
    const { messages: [sms] } = await page.ask('sms.messages', { thread: '+8613800138000' });
    states.push(sms.state + sms.error);
  }
  assert.deepEqual(states, ['accepted', 'accepted', 'unknownno_result', 'sent', 'sent', 'sent', 'sent', 'delivered', 'delivered', 'delivered']);

  const odd = await sendSms(page, app);
  await app.sync({ events: [status(odd, 'a state of a newer app')] });
  assert.deepEqual((await app.sync()).send, [], 'any report ends the offering, or the two would never stop');
});

test('a phone reports only on its own', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const other = await pairApp(server, page, { lines: [HK] });
  const id = await sendSms(page, app);
  await other.sync({ events: [status(id, 'sent')] });
  assert.equal((await app.sync()).send[0].id, id);
  assert.deepEqual((await other.sync()).send, []);
});

test('one that the phone does not get round to is marked as expired', async t => {
  const server = await startServer(t, { expiry: 300 });
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  assert.equal((await app.sync()).send[0].expired, false);
  await sleep(350);
  assert.deepEqual((await app.sync()).send.map(sms => [sms.id, sms.expired]), [[id, true]], 'the phone has to say what became of it');
  await app.sync({ events: [status(id, 'failed', 'expired')] });
  assert.equal((await page.sms(id, 'failed')).error, 'expired');
});

test('one that nobody fetched while the server was down does not go out afterwards', async t => {
  const server = await startServer(t, { unfetched: 300, sweep: 60_000 });
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  server.child.kill('SIGKILL');
  await server.exit;
  await sleep(300);
  const again = await startServer(t, {}, server.env);
  app.server = again;
  assert.deepEqual((await app.sync()).send, []);
  again.cookie = server.cookie;
  const { messages: [sms] } = await (await openPage(again)).ask('sms.messages', { thread: '+8613800138000' });
  assert.deepEqual([sms.id, sms.state, sms.error], [id, 'failed', 'phone_offline']);
});

test('a loop between phone and server is braked', async t => {
  const server = await startServer(t, {}, { LIMITS: '{"syncs":10}' });
  const { app } = await openApp(server);
  for (let n = 0; n < 10; n++) assert.equal((await app.sync()).status, 200);
  const { status: code, headers } = await app.sync();
  assert.equal(code, 429);
  assert.ok(headers['retry-after'] > 50);
});

test('the clock of the server is set back', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
  const back = () => db.exec('UPDATE message SET stored_at = stored_at + 3600000'); // an hour: the same as setting the clock
  const handed = await sendSms(page, app);
  assert.equal((await app.sync()).send[0].expired, false);
  back();
  assert.deepEqual((await app.sync()).send.map(sms => [sms.id, sms.expired]), [[handed, true]], 'nobody knows how old it is');
  await app.sync({ events: [status(handed, 'failed', 'expired')] });
  const id = await sendSms(page, app);
  back();
  db.close();
  assert.deepEqual((await app.sync()).send, [], 'or it would go out up to an hour late');
  assert.equal((await page.sms(id, 'failed')).error, 'phone_offline');
});

test('a phone whose clock is wrong, and one that was away for a month', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const day = 24 * 3600_000;
  for (const [shift, right] of [[-20_000 * day, false], [400 * day, false], [3600_000, false], [-30 * day, true], [0, true]]) {
    const event = incoming({ at: Date.now() + shift });
    await app.sync({ events: [event] });
    const { at, storedAt } = await page.sms(event.id);
    if (right) assert.equal(at, event.at);
    else assert.equal(at, storedAt);
  }
  const { messages } = await page.ask('sms.messages', { thread: '95588' });
  assert.deepEqual(messages.map(m => m.seq), [5, 4, 3, 2, 1], 'the order is the one of arrival');
});

test('SIGTERM ends a request that is being held', async t => {
  const server = await startServer(t);
  const { app } = await openApp(server);
  const poll = app.sync({ wait: 60 });
  await sleep(100);
  const asked = performance.now();
  server.child.kill('SIGTERM');
  assert.deepEqual((await poll).send, []);
  assert.equal(await server.exit, 0);
  assert.ok(performance.now() - asked < 900);
});

test('the token is looked at before the body, and the body has a limit', async t => {
  const server = await startServer(t);
  const { app } = await openApp(server);
  const big = 'x'.repeat(200 * 1024); // up to 256 KB a client gets to see an answer that was given before the body was read
  for (const token of ['', 'x', `${app.device.id}.${'A'.repeat(43)}`, `${'A'.repeat(12)}.${'A'.repeat(43)}`]) assert.equal((await app.sync({ token, body: big })).status, 401);
  assert.equal((await app.sync({ body: big })).status, 400);
  const { status: refused } = await app.sync({ body: 'x'.repeat(2 * 1024 * 1024) }).catch(() => ({ status: 413 })); // cut off while it was writing
  assert.equal(refused, 413);
  for (const body of ['', '{', 'null', '[]', '5']) assert.equal((await app.sync({ body })).status, 400, body);
  assert.equal((await app.sync({ body: '{}' })).status, 200);
  assert.equal((await request(server, 'POST', '/device/sync', { headers: { Cookie: server.cookie }, body: '{}' })).status, 401, 'a login is not a phone');
});

test('the log of all this holds no number, text, code or token', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const event = incoming({ from: '+8613912345678', text: '机密 987654' });
  await app.sync({ events: [event] });
  const id = await sendSms(page, app, { to: '13987654321', text: '也是机密' });
  await app.sync({ events: [status(id, 'failed', '13987654321'), { type: '机密', id }] });
  page.send('sms.send', { id: randomUUID(), line: 5, to: 'x', text: '机密' });
  page.send('sms.send', { text: '机密', to: '13987654321' });
  await app.sync({ body: '{"events": 机密' });
  await until(() => server.out.includes('无法识别'), 'the log');
  const log = server.out + server.err;
  for (const secret of ['3912345678', '3987654321', '机密', '987654', app.token, app.token.split('.')[1]]) assert.ok(!log.includes(secret), secret);
});
