// The list of the calls that are over.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ID, NUMBER, openPage, openPhone, PHONE, settled, sleep, startCall, startServer, stateDir, until } from './helpers.js';

const SIMS = [{ id: 2, slot: 0, label: '中国移动', number: '', country: 'cn' }, { id: 5, slot: 1, label: 'HK Mobile', number: '+85261234567', country: 'hk' }];
const CAN = { version: '1.2', sims: SIMS, can: ['incoming'] };
const CN = '中国移动 卡 1 · Fake 1', HK = '+852\u00a06123\u00a04567';
const id = letter => letter.repeat(32);
const near = (value, wanted) => assert.ok(Math.abs(value - wanted) < 5000, `${value} is not about ${wanted}`);
const ring = (phone, callId, fields) => phone.send('call.incoming', { callId, number: NUMBER, sim: 2, at: Date.now(), ...fields });
const miss = (phone, callId, fields) => phone.send('call.missed', { callId, number: NUMBER, sim: 2, at: Date.now(), ...fields });
const say = (phone, callId, state, reason) => phone.send('call.state', { callId, state, reason });

// Everything the phone has said before has been handled: a call that nobody knows is to be hung up.
async function heard(phone) {
  say(phone, id('f'), 'active');
  await phone.next('call.hangup');
}

async function open(t, { timers, env, phone: options } = {}) {
  const server = await startServer(t, timers, env);
  const page = await openPage(server);
  const hello = await page.next('hello');
  const phone = await openPhone(server, { hello: CAN, ...options });
  await page.next('phones');
  return { server, page, phone, hello };
}

const call = (page, phone, fields) => startCall(page, phone, { number: NUMBER, mode: 'sim', sim: 2, ...fields });

// What the list says next: [dir, reason, was it on], newest first.
async function told(page, count) {
  const { calls, missed } = await page.next('calls');
  return { calls, missed, brief: calls.slice(0, count).map(({ dir, reason, activeAt }) => [dir, reason, activeAt !== null]) };
}

test('calls from the page are kept, whatever became of them, and echo tests are not', async t => {
  const { server, page, phone } = await open(t);
  const { callId } = await call(page, phone, { sim: 5 });
  say(phone, callId, 'active');
  say(phone, callId, 'ended', 'remote_hangup');
  const { calls: [first], missed } = await told(page);
  near(first.at, Date.now());
  assert.ok(first.activeAt >= first.at && first.endedAt >= first.activeAt);
  assert.deepEqual([{ ...first, at: 0, activeAt: 0, endedAt: 0 }, missed], [{ seq: 1, dir: 'out', number: NUMBER, line: HK, at: 0, activeAt: 0, endedAt: 0, reason: 'remote_hangup' }, 0]);

  for (const reason of ['no_answer', 'not_connected', 'rtc_failed', 'phone_busy', 'error']) {
    say(phone, (await call(page, phone)).callId, 'ended', reason);
    assert.deepEqual((await told(page, 1)).brief, [['out', reason, false]]);
  }
  const { callId: last } = await call(page, phone);
  page.send('call.hangup', { callId: last });
  say(phone, last, 'ended', 'local_hangup');
  assert.deepEqual((await told(page, 1)).brief, [['out', 'local_hangup', false]]);

  const { callId: echo } = await call(page, phone, { mode: 'test' });
  say(phone, echo, 'active');
  say(phone, echo, 'ended', 'local_hangup');
  page.send('call.start', { number: '110', mode: 'sim' });
  await settled(page);
  assert.deepEqual(page.got('calls'), []);
  assert.deepEqual((await (await openPage(server)).next('hello')).calls.map(({ seq }) => seq), [7, 6, 5, 4, 3, 2, 1]);
  assert.ok(!server.out.includes(NUMBER));
});

test('calls that come in, by what became of them', async t => {
  const { page, phone } = await open(t);
  ring(phone, id('a'));
  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  say(phone, id('a'), 'active');
  say(phone, id('a'), 'ended', 'local_hangup');
  assert.deepEqual((await told(page)).brief, [['in', 'local_hangup', true]]);

  for (const [letter, reason] of [['b', 'taken'], ['c', 'rejected']]) {
    ring(phone, id(letter));
    say(phone, id(letter), 'ended', reason);
    const { brief, missed } = await told(page, 1);
    assert.deepEqual([brief, missed], [[['in', reason, false]], 0]);
  }
  ring(phone, id('d'), { number: '', sim: 5 });
  miss(phone, id('d'), { number: '', sim: 5 });
  say(phone, id('d'), 'ended', 'missed');
  const { calls: [last], missed } = await told(page);
  assert.deepEqual([last.number, last.line, last.reason, missed], ['', HK, 'missed', 1]);
  await settled(page);
  assert.deepEqual(page.got('calls'), [], 'told once');
});

test('declined on the page: not missed, also if the caller was quicker or it had been answered already', async t => {
  const { page, phone } = await open(t);
  ring(phone, id('a'));
  await page.next('call.incoming');
  page.send('call.hangup', { callId: id('a') });
  await phone.next('call.hangup');
  miss(phone, id('a'));
  say(phone, id('a'), 'ended', 'missed');
  ring(phone, id('b'));
  await page.next('call.incoming');
  page.send('call.answer', { callId: id('b') });
  await phone.next('call.answer');
  page.send('call.hangup', { callId: id('b') });
  await phone.next('call.hangup');
  say(phone, id('b'), 'ended', 'local_hangup');
  await told(page);
  const { brief, missed } = await told(page);
  assert.deepEqual([brief, missed], [[['in', 'rejected', false], ['in', 'rejected', false]], 0]);
});

// The page wants it, and it comes to nothing.
async function fail(page, phone, callId, reason, fields) {
  ring(phone, callId, fields);
  page.send('call.answer', { callId });
  await phone.next('call.answer');
  say(phone, callId, 'ended', reason);
}

test('an attempt to answer that fails is the same call as the one that is offered again', async t => {
  const { page, phone } = await open(t);
  const at = Date.now() - 20_000;
  for (const [n, reason] of ['rtc_failed', 'client_lost', 'phone_busy', 'error'].entries()) await fail(page, phone, id('abcd'[n]), reason, { at });
  ring(phone, id('e'), { at });
  miss(phone, id('e'), { at });
  await until(() => page.got('calls').at(-1)?.missed, 'the end');
  const { calls } = page.got('calls').at(-1);
  assert.deepEqual(calls.map(({ seq, at, reason }) => ({ seq, at, reason })), [{ seq: 1, at, reason: 'missed' }]);
});

test('an attempt to answer that fails, and the caller is gone', async t => {
  const { page, phone } = await open(t);
  await fail(page, phone, id('a'), 'phone_busy');
  assert.deepEqual((await told(page)).brief, [['in', 'phone_busy', false]]);
  ring(phone, id('b'), { number: '01055505678' }); // somebody else
  say(phone, id('b'), 'ended', 'taken');
  assert.deepEqual((await told(page)).brief, [['in', 'taken', false], ['in', 'phone_busy', false]]);
  ring(phone, id('c'), { at: Date.now() + 10_000 }); // and later the same again
  say(phone, id('c'), 'ended', 'taken');
  assert.equal((await told(page)).calls.length, 3);
});

test('the server is stopped while somebody answers', async t => {
  const STATE_DIRECTORY = stateDir();
  const { server, page, phone } = await open(t, { env: { STATE_DIRECTORY } });
  const at = Date.now() - 4000;
  ring(phone, id('a'), { at });
  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  server.child.kill('SIGTERM');
  await phone.next('call.hangup');
  say(phone, id('a'), 'ended', 'error');
  await server.exit;
  const next = await startServer(t, {}, { STATE_DIRECTORY });
  const later = await openPage(next);
  assert.deepEqual((await later.next('hello')).calls.map(({ reason }) => reason), ['error']);
  const back = await openPhone(next, { hello: CAN });
  ring(back, id('b'), { at });
  say(back, id('b'), 'ended', 'taken');
  assert.deepEqual((await told(later)).brief, [['in', 'taken', false]]);
});

test('when it began to ring, by the phone', async t => {
  const { page, phone } = await open(t);
  const at = Date.now() - 20_000;
  ring(phone, id('a'), { at });
  say(phone, id('a'), 'ended', 'taken');
  assert.equal((await told(page)).calls[0].at, at);
});

test('what the phone says late', async t => {
  const { server, page, phone } = await open(t, { timers: { phoneWait: 100 } });
  const second = await openPhone(server, { id: 'fake-phone-2', hello: { ...CAN, model: 'Fake 2' } });
  await page.next('phones');
  ring(phone, id('a'));
  await page.next('call.incoming');
  ring(second, id('b'));
  await heard(second);
  for (const { ws } of [phone, second]) ws.terminate();
  assert.equal((await told(page)).missed, 1, 'nobody can know better yet');
  say(await openPhone(server, { hello: CAN }), id('a'), 'ended', 'taken');
  const { brief, missed } = await told(page);
  assert.deepEqual([brief, missed], [[['in', 'taken', false]], 0]);
  say(await openPhone(server, { id: 'fake-phone-2', hello: CAN }), id('b'), 'ended', 'rejected');
  assert.deepEqual((await told(page, 1)).brief, [['in', 'rejected', false]]);
});

test('it was on while the phone was away', async t => {
  const { page, phone, server } = await open(t);
  const { callId } = await call(page, phone);
  const startedAt = Date.now();
  phone.ws.terminate();
  await page.next('phones');
  const back = await openPhone(server, { hello: CAN });
  await sleep(30);
  back.send('call.state', { callId, state: 'ended', reason: 'remote_hangup', activeAt: startedAt + 10 });
  assert.equal((await told(page)).calls[0].activeAt, startedAt + 10);
  const { callId: other } = await call(page, back);
  back.send('call.state', { callId: other, state: 'ended', reason: 'remote_hangup', activeAt: 5 }); // its clock is wrong
  near((await told(page)).calls[0].activeAt, Date.now());
});

test('declined while the phone is away, and it never gets worse', async t => {
  const { server, page, phone } = await open(t, { timers: { phoneWait: 150, hangup: 5000 } });
  ring(phone, id('a'));
  await page.next('call.incoming');
  phone.ws.terminate();
  await page.next('phones');
  page.send('call.hangup', { callId: id('a') });
  const { brief, missed } = await told(page);
  assert.deepEqual([brief, missed], [[['in', 'rejected', false]], 0]);
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('b'));
  say(back, id('b'), 'ended', 'taken');
  await told(page);
  miss(back, id('b')); // as after a restart of the server
  await back.next('call.noted');
  await settled(page);
  assert.deepEqual(page.got('calls'), []);
});

test('a phone only forgets what has been stored', async t => {
  const STATE_DIRECTORY = stateDir();
  const { server, page, phone } = await open(t, { env: { STATE_DIRECTORY } });
  const db = new DatabaseSync(path.join(STATE_DIRECTORY, 'sms.db'));
  db.exec('BEGIN IMMEDIATE');
  miss(phone, id('a'));
  await until(() => server.err.includes('出错'), 'the error');
  await heard(phone);
  assert.deepEqual(phone.got('call.noted'), []);
  db.exec('ROLLBACK');
  db.close();
  miss(phone, id('a'));
  await phone.next('call.noted');
  assert.equal((await told(page)).missed, 1);
});

test('a call that ends while it waits for another one', async t => {
  const { server, page, phone } = await open(t);
  const second = await openPhone(server, { id: 'fake-phone-2', hello: { ...CAN, model: 'Fake 2', sims: [SIMS[0]] } });
  await page.next('phones');
  const { callId } = await call(page, phone, { phone: ID });
  ring(second, id('a'));
  say(second, id('a'), 'ended', 'taken');
  const { brief, calls } = await told(page);
  assert.deepEqual([brief, calls[0].line], [[['in', 'taken', false]], '中国移动 卡 1 · Fake 2']);
  ring(second, id('b'));
  miss(second, id('b'));
  say(second, id('b'), 'ended', 'missed');
  assert.equal((await told(page)).missed, 1);
  say(phone, callId, 'ended', 'no_answer');
  assert.deepEqual((await told(page, 3)).brief, [['in', 'missed', false], ['in', 'taken', false], ['out', 'no_answer', false]], 'by the time when they began');
});

test('missed calls count until the owner has seen them, on every page', async t => {
  const { server, page, phone } = await open(t);
  const second = await openPage(server);
  for (const letter of 'abc') miss(phone, id(letter));
  await until(() => second.got('calls').length === 3, 'all of them');
  assert.deepEqual(page.got('calls').map(({ missed }) => missed), [1, 2, 3]);
  page.inbox = [];
  second.inbox = [];
  for (const upTo of [undefined, null, '3', 1.5]) page.send('calls.seen', { upTo });
  page.send('calls.seen', { upTo: 2 });
  assert.equal((await second.next('calls')).missed, 1, 'the third came while the page was looking elsewhere');
  page.send('calls.seen', { upTo: 2 });
  page.send('calls.seen', { upTo: 99 });
  assert.equal((await second.next('calls')).missed, 0);
  assert.deepEqual((await told(page)).brief.length, 3, 'they stay in the list');
  miss(phone, id('d'));
  assert.equal((await second.next('calls')).missed, 1, 'a later one is not seen yet');
});

test('clearing the list leaves what came in meanwhile, and nothing comes back', async t => {
  const STATE_DIRECTORY = stateDir();
  const { server, page, phone } = await open(t, { env: { STATE_DIRECTORY } });
  for (const letter of 'abc') miss(phone, id(letter));
  await until(() => page.got('calls').length === 3, 'all of them');
  page.inbox = [];
  page.send('calls.clear', { upTo: 2 });
  const { calls, missed } = await told(page);
  assert.deepEqual([calls.map(({ seq }) => seq), missed], [[3], 1]);
  miss(phone, id('a')); // the phone has not heard that it is known
  await until(() => phone.got('call.noted').length === 4, 'the answer');
  await settled(page);
  assert.deepEqual(page.got('calls'), []);
  server.child.kill('SIGKILL');
  await server.exit;
  const next = await startServer(t, {}, { STATE_DIRECTORY });
  const later = await (await openPage(next)).next('hello');
  assert.deepEqual([later.calls, later.missed], [calls, 1], 'also after a restart');
});

test('the phone is gone while it rings, and back in time after all', async t => {
  const { server, page, phone } = await open(t, { timers: { phoneWait: 100 } });
  ring(phone, id('a'));
  await page.next('call.incoming');
  phone.ws.terminate();
  assert.equal((await told(page)).missed, 1);
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('a'));
  await page.next('call.incoming');
  page.send('call.answer', { callId: id('a') });
  await back.next('call.answer');
  say(back, id('a'), 'active');
  say(back, id('a'), 'ended', 'remote_hangup');
  const { calls, missed, brief } = await told(page);
  assert.deepEqual([brief, calls[0].seq, missed], [[['in', 'remote_hangup', true]], 1, 0], 'the same entry');
});

test('a daemon that has been started again does not make two of one call', async t => {
  const { server, page, phone } = await open(t);
  ring(phone, id('a'));
  await page.next('call.incoming');
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('b'));
  miss(back, id('b'));
  assert.deepEqual((await told(page)).brief, [['in', 'missed', false]]);
  await settled(page);
  assert.deepEqual(page.got('calls'), []);
});

test('the clock of a phone is wrong, and one that was away tells later', async t => {
  const { page, phone } = await open(t);
  const hour = 3600_000, now = Date.now();
  for (const [letter, at] of [['a', now - hour], ['b', now + hour], ['c', 5], ['d', 'now'], ['e', now - 2 * hour]]) miss(phone, id(letter), { at });
  await until(() => page.got('calls').length === 5, 'all of them');
  const { calls } = page.got('calls').at(-1);
  assert.deepEqual(calls.map(({ seq }) => seq), [4, 3, 2, 1, 5]);
  assert.deepEqual(calls.slice(3).map(({ at }) => at), [now - hour, now - 2 * hour]);
  calls.slice(0, 3).forEach(({ at }) => near(at, now));
});

test('the last fifty are shown', async t => {
  const { server, page, phone } = await open(t);
  for (let n = 1; n <= 60; n++) miss(phone, n.toString(16).padStart(32, '0'), { at: Date.now() - n * 1000 });
  await until(() => page.got('calls').length === 60, 'all of them');
  const { calls, missed } = await (await openPage(server)).next('hello');
  assert.deepEqual([calls.length, calls[0].seq, calls.at(-1).seq, missed], [50, 1, 50, 60]);
});

test('which number it was: as the phone said it then, and the only SIM if it names none', async t => {
  const { page, phone } = await open(t, { phone: { hello: { ...CAN, sims: [SIMS[1]] } } });
  miss(phone, id('a'), { sim: null });
  assert.equal((await told(page)).calls[0].line, HK);
  phone.send('phone.hello', { ...PHONE, ...CAN });
  await page.next('phones');
  miss(phone, id('b'), { sim: null });
  assert.deepEqual((await told(page)).calls.map(({ line }) => line), ['Fake 1', HK]);
  miss(phone, id('c'), { sim: 2 });
  assert.equal((await told(page)).calls[0].line, CN);
});

// 8 digits that came in on the SIM of Hong Kong are somebody else when they are dialled with the other one.
test('a number is the same party on every line', async t => {
  const { page, phone } = await open(t);
  const numbers = [
    [5, '61112222', '+85261112222'], [5, '+85261112222', '+85261112222'], [2, '61112222', '61112222'], [2, '0085261112222', '+85261112222'],
    [2, '13800138000', '+8613800138000'], [5, '+8613800138000', '+8613800138000'], [5, '95588', '95588'], [2, NUMBER, NUMBER], [null, '61112222', '61112222'],
  ];
  for (const [i, [sim, number, wanted]] of numbers.entries()) {
    miss(phone, id(String(i)), { sim, number });
    assert.equal((await told(page)).calls[0].number, wanted, `${number} on ${sim}`);
  }
  say(phone, (await call(page, phone, { sim: 5, number: '61112222' })).callId, 'ended', 'no_answer');
  assert.equal((await told(page)).calls[0].number, '+85261112222', 'one that was dialled too');
});
