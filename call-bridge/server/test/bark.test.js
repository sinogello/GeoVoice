// What the owner's iPhone is told through Bark.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { CN, incoming, openApp, sendSms } from './app.js';
import { Apple } from './apple.js';
import { as, NUMBER, openPage, openPhone, ORIGIN, PHONE, settled, sleep, startServer, stateDir, until } from './helpers.js';

const TOKEN = randomBytes(32).toString('hex');
const OWN = '+8613900000001', SHOWN = '+86\u00a0139\u00a00000\u00a00001';
const SIM = { id: CN.sub, slot: 0, label: '中国移动', number: OWN, country: 'cn' };
const id = letter => letter.repeat(32);
const now = () => Date.now() / 1000;
const near = (value, wanted) => assert.ok(Math.abs(value - wanted) < 5, `${value} is not about ${wanted}`);

// The state that the page ends up with: a change is told as well.
async function ask(page, type, body) {
  page.inbox = page.inbox.filter(m => m.type !== 'bark');
  page.send(type, body);
  const first = await page.next('bark');
  return type === 'bark.test' ? await settled(page).then(() => page.got('bark').at(-1) ?? first) : first;
}

async function open(t, { timers = {}, loud = false, env = {} } = {}) {
  const apple = await Apple.start(t);
  const server = await startServer(t, { barkAgain: 20, ...timers }, { ...apple.env, ...env });
  const page = await openPage(server);
  await page.next('hello');
  await ask(page, 'bark.set', { token: TOKEN, loud });
  return { apple, server, page };
}

const CAN = { sims: [SIM], can: ['incoming'] };
const miss = (phone, callId, fields) => phone.send('call.missed', { callId, number: NUMBER, sim: SIM.id, at: Date.now(), ...fields });

async function openRinging(t, { number = NUMBER, ...options } = {}) {
  const opened = await open(t, options);
  const phone = await openPhone(opened.server, { hello: CAN });
  const ring = (callId, number, sim = SIM.id) => phone.send('call.incoming', { callId, number, sim, at: Date.now() });
  const end = (callId, reason) => phone.send('call.state', { callId, state: 'ended', reason });
  ring(id('a'), number);
  return { ...opened, phone, ring, end };
}

test('setting it up, trying it and switching it off', async t => {
  const STATE_DIRECTORY = stateDir();
  const apple = await Apple.start(t);
  const server = await startServer(t, {}, { ...apple.env, STATE_DIRECTORY });
  const page = await openPage(server), second = await openPage(server);
  assert.deepEqual((await page.next('hello')).bark, { on: false, tail: '', loud: false, state: '' });
  const shown = fields => ({ type: 'bark', on: true, tail: TOKEN.slice(-4), loud: false, state: '', ...fields });

  for (const wrong of [{}, { token: TOKEN }, { token: TOKEN.slice(1), loud: true }, { token: TOKEN.toUpperCase(), loud: true }, { token: 5, loud: true }, { token: [TOKEN], loud: true }]) page.send('bark.set', wrong);
  assert.deepEqual(await ask(page, 'bark.set', { loud: true }), shown({ on: false, tail: '' }), 'nothing to change yet');
  assert.deepEqual(await ask(page, 'bark.set', { token: TOKEN, loud: false }), shown());
  await second.next('bark');
  assert.deepEqual(await second.next('bark'), shown(), 'on every page');

  page.send('bark.test');
  const push = await apple.next();
  assert.equal(push.token, TOKEN);
  assert.deepEqual(['apns-topic', 'apns-push-type', 'apns-priority', 'apns-collapse-id'].map(name => push.headers[name]), ['me.fin.bark', 'alert', '10', 'test']);
  near(Number(push.headers['apns-expiration']), now() + 30);
  const { iss, iat } = apple.claims(push);
  assert.equal(iss, '5U8LBRXG3A');
  near(iat, now());
  const { aps, ...rest } = push.payload;
  assert.deepEqual([aps.alert.title, aps.sound, aps['mutable-content']], ['来电会这样响', 'multiwayinvitation.caf', 1]);
  assert.deepEqual(rest, { id: 'test', url: ORIGIN, call: '1', isarchive: '0', group: '来电', level: 'timeSensitive' });
  assert.equal((await page.next('bark')).state, 'ok');
  assert.equal((await page.next('bark')).state, 'ok', 'the answer to the page comes in any case');

  assert.equal((await ask(page, 'bark.set', { loud: true })).loud, true);
  page.send('bark.test');
  const { level, volume } = (await apple.next()).payload;
  assert.deepEqual([level, volume], ['critical', '7']);
  server.child.kill('SIGTERM');
  await server.exit;

  const next = await startServer(t, {}, { ...apple.env, STATE_DIRECTORY });
  const later = await openPage(as(next, server.cookie));
  assert.deepEqual((await later.next('hello')).bark, { on: true, tail: TOKEN.slice(-4), loud: true, state: '' });
  assert.deepEqual(await ask(later, 'bark.set', { token: 'b'.repeat(64), loud: true }), shown({ tail: 'bbbb', loud: true }));
  assert.deepEqual(await ask(later, 'bark.off'), { type: 'bark', on: false, tail: '', loud: false, state: '' });
  await ask(later, 'bark.test');
  await until(() => apple.got.length >= 2, 'the last words');
  await sleep(50);
  assert.deepEqual(apple.got.map(({ token, payload }) => [token, /已停用/.test(payload.aps.alert.title)]), [[TOKEN, true], ['b'.repeat(64), true]], 'each iPhone hears that it hears no more');
  assert.ok(![server.out, server.err, next.out, next.err].join().includes(TOKEN));
});

test('without the key nothing of it is there', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  assert.equal((await page.next('hello')).bark, null);
  page.send('bark.set', { token: TOKEN, loud: true });
  await settled(page);
  assert.deepEqual(page.got('bark'), []);
});

test('a call rings again as long as nobody has taken it, and is withdrawn then', async t => {
  const { apple, server, page, phone } = await openRinging(t, { timers: { barkRing: 200 } });
  const first = await apple.next();
  const { aps, ...rest } = first.payload;
  assert.deepEqual(aps, {
    alert: { title: '来电 01055501234', subtitle: `打给 ${SHOWN}`, body: '点这里打开网页接听' },
    sound: 'multiwayinvitation.caf', category: 'myNotificationCategory', 'thread-id': '来电', 'mutable-content': 1,
  });
  assert.deepEqual(rest, { id: id('a'), url: `${ORIGIN}/#call`, call: '1', isarchive: '0', group: '来电', level: 'timeSensitive' });
  assert.equal(first.headers['apns-collapse-id'], id('a'));
  assert.deepEqual((await apple.next()).payload, first.payload, 'after 30 s, here 200 ms');

  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  const gone = await until(() => apple.got.find(({ payload }) => payload.delete), 'the end');
  assert.deepEqual(gone.payload, { aps: { 'content-available': 1, 'mutable-content': 1 }, id: id('a'), isarchive: '0', delete: '1' });
  assert.deepEqual([gone.headers['apns-push-type'], gone.headers['apns-priority'], gone.headers['apns-collapse-id']], ['background', '5', id('a')]);
  apple.got = [];
  await sleep(300);
  assert.deepEqual(apple.got, []);
  assert.ok(!server.out.includes(NUMBER) && !server.out.includes(OWN) && server.out.includes('来电通知已送出'));
});

test('a number that comes later is told at once', async t => {
  const { apple, ring } = await openRinging(t, { number: '' });
  assert.equal((await apple.next()).payload.aps.alert.title, '来电 未知号码');
  ring(id('a'), '13800138000');
  const { payload } = await apple.next();
  assert.deepEqual([payload.aps.alert.title, payload.id], ['来电 138\u00a00013\u00a08000', id('a')]);
});

test('which of the owner\'s numbers: without its number the SIM and the phone, without a SIM the phone', async t => {
  const { apple, phone, ring, end } = await openRinging(t);
  await apple.next();
  end(id('a'), 'rejected');
  assert.equal((await apple.next()).payload.delete, '1');
  phone.send('phone.hello', { ...PHONE, sims: [{ ...SIM, number: '' }], can: ['incoming'] });
  ring(id('b'), NUMBER);
  assert.equal((await apple.next()).payload.aps.alert.subtitle, '打给 中国移动 卡 1 · Fake 1');
  end(id('b'), 'taken');
  assert.equal((await apple.next()).payload.delete, '1');
  ring(id('c'), NUMBER, null);
  assert.equal((await apple.next()).payload.aps.alert.subtitle, '打给 Fake 1');
});

test('a missed call takes the place of the ringing one, and is told once', async t => {
  const { apple, server, phone, end } = await openRinging(t);
  const { page, app } = await openApp(server);
  await apple.next();
  miss(phone, id('a'));
  end(id('a'), 'missed');
  assert.deepEqual(await phone.next('call.noted'), { type: 'call.noted', callId: id('a') });
  const { headers, payload } = await apple.next();
  assert.deepEqual(payload, {
    aps: { alert: { title: '未接来电 01055501234', subtitle: `打给 ${SHOWN}` }, category: 'myNotificationCategory', 'thread-id': '来电', 'mutable-content': 1 },
    id: id('a'), group: '来电', isarchive: '0', url: ORIGIN,
  });
  near(Number(headers['apns-expiration']), now() + 24 * 3600);
  assert.equal((await page.next('calls')).missed, 1);
  const event = incoming();
  await app.sync({ events: [event] });
  assert.match((await apple.next()).payload.aps.alert.title, /^95588$/, 'the next one is about a real SMS');
});

test('calls that nobody could be told about while the phone was away', async t => {
  const { apple, server, page } = await open(t);
  const phone = await openPhone(server, { hello: CAN });
  const at = Date.now() - 3600_000;
  miss(phone, id('a'), { at });
  miss(phone, id('b'), { number: '', sim: null });
  assert.deepEqual([(await apple.next()).payload.aps.alert.title, (await apple.next()).payload.aps.alert.title], ['未接来电 01055501234', '未接来电 未知号码']);
  miss(phone, id('a'), { at }); // it has not heard that it is known
  await until(() => phone.got('call.noted').length === 3, 'the answers');
  await settled(page);
  const told = page.got('calls');
  assert.deepEqual([told.length, told[1].missed, told[1].calls.map(call => [call.number, call.reason])], [2, 2, [['', 'missed'], [NUMBER, 'missed']]]);
  assert.equal(told[1].calls[1].at, at);
  assert.deepEqual(page.got('call.incoming'), []);
});

test('the phone gets lost while it rings: that counts as missed', async t => {
  const { apple, server, page, phone } = await openRinging(t, { timers: { phoneWait: 100 } });
  await apple.next();
  phone.ws.terminate();
  assert.equal((await apple.next()).payload.aps.alert.title, '未接来电 01055501234');
  assert.equal((await page.next('calls')).missed, 1);
  const back = await openPhone(server, { hello: CAN });
  miss(back, id('a'));
  await back.next('call.noted');
  await settled(page);
  assert.deepEqual([page.got('calls'), apple.got.filter(({ payload }) => payload.delete)], [[], []], 'once is enough');
});

test('declined while the phone is away: not missed, even if the caller was quicker', async t => {
  const { apple, server, page, phone } = await openRinging(t, { timers: { hangup: 100 } });
  await apple.next();
  phone.ws.terminate();
  page.send('call.hangup', { callId: id('a') });
  assert.equal((await page.next('call.state')).reason, 'rejected');
  assert.equal((await apple.next()).payload.delete, '1');
  const back = await openPhone(server, { hello: CAN });
  miss(back, id('a'));
  await back.next('call.noted');
  await settled(page);
  assert.deepEqual([page.got('calls').map(({ missed, calls }) => [missed, calls[0].reason]), apple.got], [[[0, 'rejected']], []]);
});

test('an SMS with its sender, the number it came to, its text and its code', async t => {
  const { apple, server } = await open(t);
  const { page, app } = await openApp(server);
  const event = incoming({ text: '【银行】验证码 482913，5 分钟内有效' });
  await app.sync({ events: [event] });
  const { headers, payload } = await apple.next();
  assert.deepEqual(payload, {
    aps: {
      alert: { title: '95588', subtitle: `发给 ${SHOWN}`, body: '【银行】验证码 482913，5 分钟内有效' },
      sound: 'default', category: 'myNotificationCategory', 'thread-id': '95588', 'mutable-content': 1,
    },
    group: '95588', isarchive: '0', url: `${ORIGIN}/#sms=95588`, copy: '482913',
  });
  assert.equal(headers['apns-collapse-id'], undefined, 'each has a place of its own');

  await app.sync({ events: [event] }); // it has not got the answer
  await sendSms(page, app);
  await app.sync({ events: [incoming({ from: '13800138000', text: '在吗', sub: null, slot: null })] });
  const next = (await apple.next()).payload;
  assert.deepEqual(next.aps.alert, { title: '138\u00a00013\u00a08000', body: '在吗' });
  assert.deepEqual([next.url, next.copy], [`${ORIGIN}/#sms=13800138000`, undefined]);
  await sleep(100);
  assert.deepEqual(apple.got, [], 'neither the same one again nor one that goes out');
  assert.ok(!/482913|95588|在吗/.test(server.out));
});

test('however long an SMS is, Apple takes it', async t => {
  const { apple, server } = await open(t);
  const { app } = await openApp(server);
  await app.sync({ events: [incoming({ from: '“'.repeat(100), text: `${'长'.repeat(599)}🙂${'长'.repeat(900)}` }), incoming({ text: '\n"'.repeat(2000) })] });
  const pushes = [await apple.next(), await apple.next()];
  for (const { size } of pushes) assert.ok(size <= 4096, `${size}`);
  assert.equal(pushes[0].payload.aps.alert.body, `${'长'.repeat(599)}\ufffd…`, 'not half of a character');
});

test('a token that Apple does not know is not used any more', async t => {
  const { apple, server, page } = await open(t);
  const { app } = await openApp(server);
  apple.answer = () => ({ status: 410, reason: 'Unregistered' });
  await app.sync({ events: [incoming()] });
  await apple.next();
  assert.equal((await page.next('bark')).state, 'token');
  await app.sync({ events: [incoming()] });
  assert.equal((await ask(page, 'bark.set', { loud: true })).state, 'token', 'the switch does not change that');
  assert.deepEqual(apple.got, []);
  assert.equal((await (await openPage(server)).next('hello')).bark.state, 'token');

  apple.answer = () => ({ status: 400, reason: 'BadDeviceToken' });
  assert.equal((await ask(page, 'bark.test')).state, 'token');
  assert.equal(apple.got.splice(0).length, 1, 'but the owner can try it');
  apple.answer = () => ({ status: 200 });
  assert.equal((await ask(page, 'bark.set', { token: id('b') + id('c'), loud: true })).state, '');
  assert.equal((await ask(page, 'bark.test')).state, 'ok');
  assert.equal((await apple.next()).token, id('b') + id('c'));
  assert.ok(!server.out.includes(TOKEN));
});

test('what goes wrong for a moment is tried again', async t => {
  const { apple, page } = await open(t, { timers: { barkTry: 300 } });
  const answers = [{ status: 503 }, { status: 403, reason: 'ExpiredProviderToken' }, { status: 200 }];
  apple.answer = () => answers.shift();
  assert.equal((await ask(page, 'bark.test')).state, 'ok');
  const [one, two, three] = apple.got.splice(0);
  assert.equal(one.headers.authorization, two.headers.authorization);
  assert.notEqual(two.headers.authorization, three.headers.authorization, 'with a new authorisation');
  apple.claims(three);
  await page.next('bark');

  answers.push(null, { status: 200 });
  assert.equal((await ask(page, 'bark.test')).state, 'ok', 'Apple has not answered the first one');
  assert.deepEqual([apple.got.splice(0).length, apple.sessions.length], [2, 2], 'a new connection as well');

  apple.cut();
  await sleep(50);
  answers.push({ status: 200 });
  assert.equal((await ask(page, 'bark.test')).state, 'ok', 'Apple has closed the connection');
  assert.equal(apple.got.splice(0).length, 1);

  apple.answer = () => ({ status: 413, reason: 'PayloadTooLarge' });
  assert.equal((await ask(page, 'bark.test')).state, 'refused');
  assert.equal(apple.got.length, 1, 'no use in saying it again');
});

test('Apple cannot be reached: the page says so, and the next one gets there', async t => {
  const { apple, server, page } = await open(t);
  const { port } = apple.server.address();
  apple.stop();
  assert.equal((await ask(page, 'bark.test')).state, 'unreachable');
  assert.match(server.out, /试发的通知没有送出：ECONNREFUSED/);
  const back = await Apple.start(t, port);
  await page.next('bark');
  assert.equal((await ask(page, 'bark.test')).state, 'ok');
  assert.equal(back.got.length, 1);
});

test('Apple cannot be reached when somebody calls: it is tried again as long as it rings', async t => {
  const { apple, ring } = await openRinging(t);
  await apple.next();
  const { port } = apple.server.address();
  apple.stop();
  ring(id('b'), NUMBER);
  await sleep(300); // more than the three tries take
  const back = await Apple.start(t, port);
  assert.equal((await back.next()).payload.id, id('b'), 'long before the 30 s are over');
});

test('nobody waits for a notification about a call that is over', async t => {
  const { apple, page, end } = await openRinging(t, { timers: { barkAgain: 300 } });
  apple.answer = () => ({ status: 500 });
  await apple.next();
  end(id('a'), 'rejected');
  assert.equal((await apple.next()).payload.delete, '1');
  await sleep(400);
  assert.deepEqual(apple.got.filter(({ payload }) => payload.call), []);
  assert.equal((await page.next('call.state')).reason, 'rejected');
});
