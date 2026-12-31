import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectPhone, NUMBER, openPage, openPhone, PHONE, settled, sleep, startCall, startServer, until } from './helpers.js';

const card = (id, slot = 0) => ({ id, slot, label: 'A', number: '' });
const REDMI = { id: 'redmi-00001', hello: { model: 'Redmi', sims: [card(1), card(2, 1)] } };
const PIXEL = { id: 'pixel_00002', hello: { model: 'Pixel', sims: [card(1)] } };
const shown = ({ id, hello }) => ({ id, ...PHONE, can: [], own: false, ...hello });
const ended = (callId, reason) => ({ type: 'call.state', callId, state: 'ended', reason });
const hangup = (callId, reason) => ({ type: 'call.hangup', callId, reason });
const onRedmi = { number: NUMBER, mode: 'sim', phone: REDMI.id, sim: 2 };
const onPixel = { number: NUMBER, mode: 'sim', phone: PIXEL.id, sim: 1 };

async function openTwo(t, timers) {
  const server = await startServer(t, timers);
  const page = await openPage(server);
  await page.next('hello');
  const redmi = await openPhone(server, REDMI);
  await page.next('phones');
  const pixel = await openPhone(server, PIXEL);
  await page.next('phones');
  return { server, page, redmi, pixel };
}

async function refused(page, body, reason) {
  page.send('call.start', { number: NUMBER, mode: 'sim', ...body });
  assert.deepEqual(await page.next('call.rejected'), { type: 'call.rejected', reason }, JSON.stringify(body));
}

async function end(page, phone, callId, reason = 'no_answer') {
  phone.send('call.state', { callId, state: 'ended', reason });
  assert.deepEqual(await page.next('call.state'), ended(callId, reason));
}

test('the pages see all phones that have said hello, always in the same order', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  await page.next('hello');
  const told = async (...phones) => assert.deepEqual(await page.next('phones'), { type: 'phones', phones: phones.map(shown) });
  const twin = { id: 'redmi-00000', hello: REDMI.hello };

  const redmi = await openPhone(server, REDMI);
  await told(REDMI);
  const pixel = await connectPhone(server, PIXEL.id);
  await settled(page);
  assert.deepEqual(page.inbox, [], 'not before its hello');
  pixel.send('phone.hello', shown(PIXEL));
  await told(PIXEL, REDMI);
  await openPhone(server, twin);
  await told(PIXEL, twin, REDMI);
  assert.deepEqual((await (await openPage(server)).next('hello')).phones, [PIXEL, twin, REDMI].map(shown));

  redmi.send('phone.hello', shown(REDMI));
  redmi.send('phone.hello', { ...shown(REDMI), busy: true });
  await told(PIXEL, twin, { ...REDMI, hello: { ...REDMI.hello, busy: true } });
  pixel.ws.terminate();
  await told(twin, { ...REDMI, hello: { ...REDMI.hello, busy: true } });
  assert.deepEqual(page.inbox, []);
});

test('a call goes to the phone that was chosen, and only there', async t => {
  const { server, page, redmi, pixel } = await openTwo(t);
  for (const [phone, other, body] of [[redmi, pixel, onRedmi], [pixel, redmi, onPixel], [redmi, pixel, { mode: 'test', phone: REDMI.id }]]) {
    const { callId, start } = await startCall(page, phone, body);
    assert.equal(start.sim, body.sim);
    const { call } = await (await openPage(server)).next('hello');
    assert.deepEqual([call.phone, call.sim], [body.phone, body.sim]);
    for (const { phone: id } of [onRedmi, onPixel]) await refused(page, { phone: id, sim: 1 }, 'call_in_progress');
    page.send('rtc.offer', { callId, sdp: 'x' });
    await phone.next('rtc.offer');
    page.send('call.phoneMic', { callId, muted: true });
    await phone.next('call.phoneMic');
    page.send('call.hangup', { callId });
    assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'local_hangup'));
    await end(page, phone, callId, 'local_hangup');
    assert.deepEqual([phone.inbox, other.inbox], [[], []]);
  }
});

test('without a chosen phone nobody guesses', async t => {
  const { page, redmi, pixel } = await openTwo(t);
  for (const body of [{}, { sim: 1 }, { sim: 2 }, { mode: 'test' }]) await refused(page, body, 'no_sim');
  await refused(page, { phone: REDMI.id }, 'no_sim');
  await refused(page, { phone: PIXEL.id, sim: 2 }, 'no_sim');

  redmi.ws.terminate();
  await page.next('phones');
  for (const body of [{ number: NUMBER, mode: 'sim' }, { mode: 'test' }]) await end(page, pixel, (await startCall(page, pixel, body)).callId);
  for (const mode of ['sim', 'test']) await refused(page, { mode, phone: REDMI.id, sim: 1 }, 'phone_offline');

  pixel.ws.terminate();
  await page.next('phones');
  for (const body of [{}, { mode: 'test' }, onPixel]) await refused(page, body, 'phone_offline');
  assert.deepEqual([redmi.inbox, pixel.inbox], [[], []]);
});

test('a phone that has not said hello is not there yet', async t => {
  const { server, page, redmi } = await openTwo(t);
  const third = await connectPhone(server, 'third-0003');
  await refused(page, { phone: 'third-0003' }, 'phone_offline');
  await end(page, redmi, (await startCall(page, redmi, onRedmi)).callId);
  assert.deepEqual(third.inbox, []);
});

test('the hourly limit counts the calls of all phones together', async t => {
  const { page, redmi, pixel } = await openTwo(t);
  for (let n = 0; n < 10; n++) {
    for (const [phone, body] of [[redmi, onRedmi], [pixel, onPixel]]) await end(page, phone, (await startCall(page, phone, body)).callId);
  }
  await refused(page, onRedmi, 'rate_limited');
  await refused(page, onPixel, 'rate_limited');
});

test('whatever another phone does, the call goes on', async t => {
  const { server, page, redmi, pixel } = await openTwo(t, { phoneWait: 200, report: 200, connecting: 200 });
  const { callId } = await startCall(page, redmi, onRedmi);
  redmi.send('call.state', { callId, state: 'active' });
  const { activeAt } = await page.next('call.state');

  pixel.ws.terminate(); // drops,
  await sleep(300);
  await openPhone(server, PIXEL); // comes back without a call,
  await sleep(300);
  const third = await openPhone(server, PIXEL); // is replaced,
  const foreign = { callId: 'call-of-its-own', state: 'active' };
  third.send('call.state', foreign); // has a call that nobody knows,
  assert.deepEqual(await third.next('call.hangup'), hangup(foreign.callId, 'error'));
  third.send('call.state', { callId, state: 'ended', reason: 'error' }); // and speaks about the call of the other one.
  third.send('call.phoneMic', { callId, muted: true });
  third.send('call.stats', { callId, upLevel: 1, downLevel: 1 });
  third.send('rtc.answer', { callId, sdp: 'x' });
  third.send('rtc.ice', { callId, candidate: { candidate: 'x' } });
  await connectPhone(server, 'silent-0004'); // One more never says hello.
  await sleep(300);

  assert.deepEqual(page.inbox.map(m => m.type), ['phones', 'phones']);
  assert.deepEqual([redmi.inbox, third.inbox], [[], []]);
  redmi.send('call.state', { callId, state: 'ended', reason: 'remote_hangup' });
  assert.deepEqual(await page.next('call.state'), { ...ended(callId, 'remote_hangup'), activeAt });
});

test('another phone neither stops nor starts the clocks of a call', async t => {
  const { server, page, redmi, pixel } = await openTwo(t, { phoneWait: 500, report: 300, connecting: 500 });
  const { callId } = await startCall(page, redmi, onRedmi);
  await sleep(250);
  pixel.ws.terminate();
  const reset = performance.now();
  const back = await openPhone(server, PIXEL);
  assert.deepEqual(await redmi.next('call.hangup'), hangup(callId, 'rtc_failed'), 'the time to connect');
  assert.ok(performance.now() - reset < 450);
  await end(page, redmi, callId, 'rtc_failed');

  const { callId: second } = await startCall(page, redmi, onRedmi);
  redmi.ws.terminate();
  await sleep(250);
  const gone = performance.now();
  const newer = await openPhone(server, PIXEL);
  newer.send('call.state', { callId: second, state: 'ended', reason: 'error' });
  assert.deepEqual(await page.next('call.state'), ended(second, 'phone_lost'), 'the time to return');
  assert.ok(performance.now() - gone < 450);

  const redmiBack = await openPhone(server, REDMI);
  await redmiBack.next('call.hangup');
  await until(() => page.inbox.at(-1)?.phones?.length === 2, 'both phones');
  const { callId: third } = await startCall(page, redmiBack, onRedmi);
  redmiBack.ws.terminate();
  const last = await openPhone(server, REDMI);
  newer.send('phone.hello', { ...shown(PIXEL), busy: true });
  newer.send('call.stats', { callId: third, upLevel: 0, downLevel: 0 });
  assert.deepEqual(await page.next('call.state'), ended(third, 'phone_lost'), 'the time to name the call');
  assert.deepEqual(await last.next('call.hangup'), hangup(third, 'phone_lost'));
  assert.deepEqual([back.inbox, newer.inbox.filter(m => m.type !== 'call.hangup')], [[], []]);
});

test('an unconfirmed hang-up reaches its phone, also during a call on the other one', async t => {
  const { server, page, redmi, pixel } = await openTwo(t, { hangup: 150 });
  const { callId } = await startCall(page, redmi, onRedmi);
  redmi.ws.terminate();
  await page.next('phones');
  page.send('call.hangup', { callId });
  assert.deepEqual(await page.next('call.state'), ended(callId, 'local_hangup'));

  const { callId: next } = await startCall(page, pixel, onPixel);
  pixel.send('call.state', { callId: next, state: 'active' });
  await page.next('call.state');
  const pixelBack = await openPhone(server, PIXEL);
  pixelBack.send('call.state', { callId: next, state: 'active' });
  await page.next('call.state');
  assert.deepEqual(pixelBack.inbox, [], 'it is not for this one');

  const back = await openPhone(server, REDMI);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'local_hangup'));
  back.send('call.state', { callId, state: 'ended', reason: 'local_hangup' });
  await page.next('phones');
  const again = await openPhone(server, REDMI);
  await settled(page);
  assert.deepEqual([again.inbox, pixelBack.inbox, page.inbox.filter(m => m.type !== 'calls')], [[], [], []], 'told once, and the call goes on');

  page.send('call.hangup', { callId: next });
  assert.deepEqual(await pixelBack.next('call.hangup'), hangup(next, 'local_hangup'), 'which can still be ended');
  await until(() => page.got('call.state').length, 'the end');
  const last = await openPhone(server, PIXEL);
  assert.deepEqual(await last.next('call.hangup'), hangup(next, 'local_hangup'));
  assert.deepEqual(again.inbox, []);
});

test('a confirmation that comes late, during a call on the other phone, settles the hang-up', async t => {
  const { server, page, redmi, pixel } = await openTwo(t, { hangup: 150 });
  const { callId } = await startCall(page, redmi, onRedmi);
  page.send('call.hangup', { callId });
  await page.next('call.state');
  const { callId: next } = await startCall(page, pixel, onPixel);
  pixel.send('call.state', { callId, state: 'ended', reason: 'local_hangup' }); // the wrong phone settles nothing
  redmi.send('call.state', { callId, state: 'ended', reason: 'local_hangup' });
  redmi.send('phone.hello', { ...shown(REDMI), busy: true });
  await page.next('phones');
  const back = await openPhone(server, REDMI);
  await page.next('phones');
  assert.deepEqual([back.inbox, page.inbox.filter(m => m.type !== 'calls')], [[], []]);
  await end(page, pixel, next);
});

test('the daemon 1.0, which does not name itself, works beside a new one', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  await page.next('hello');
  const old = await openPhone(server, { id: null });
  assert.deepEqual((await page.next('phones')).phones, [{ id: 'phone', ...PHONE, can: [], own: false }]);
  await end(page, old, (await startCall(page, old)).callId);

  const pixel = await openPhone(server, PIXEL);
  assert.deepEqual((await page.next('phones')).phones.map(phone => phone.id), ['phone', PIXEL.id]);
  assert.equal(old.ws.readyState, 1, 'it is not replaced');
  await refused(page, {}, 'no_sim');
  await end(page, old, (await startCall(page, old, { number: NUMBER, mode: 'sim', phone: 'phone' })).callId);
  await end(page, pixel, (await startCall(page, pixel, onPixel)).callId);

  await openPhone(server, { id: null });
  assert.equal(await old.closed, 4000, 'only its own next connection does that');
  assert.equal(pixel.ws.readyState, 1);
});

test('an X-Phone-Id that is no good counts as none', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  await page.next('hello');
  let before;
  for (const id of ['', 'short-1', 'x'.repeat(65), 'with space', 'semi;colon', 'pünktchen', '../../etc', '__proto__.x']) {
    const phone = await openPhone(server, { id, hello: { version: id } });
    assert.deepEqual((await page.next('phones')).phones.map(({ id: is, version }) => [is, version]), [['phone', id]]);
    if (before) assert.equal(await before.closed, 4000);
    before = phone;
  }
  for (const id of ['12345678', 'x'.repeat(64), '__proto__', 'constructor', 'undefined']) {
    await openPhone(server, { id });
    assert.ok((await page.next('phones')).phones.some(phone => phone.id === id), id);
  }
  for (const phone of [null, 5, {}, ['phone']]) page.send('call.start', { number: NUMBER, mode: 'sim', phone });
  await settled(page);
  assert.deepEqual([page.inbox, before.inbox, server.err], [[], [], '']);
});

test('SIGTERM hangs up on the phone with the call and closes all', async t => {
  const { server, page, redmi, pixel } = await openTwo(t);
  const { callId } = await startCall(page, pixel, onPixel);
  server.child.kill('SIGTERM');
  assert.deepEqual(await pixel.next('call.hangup'), hangup(callId, 'error'));
  pixel.send('call.state', { callId, state: 'ended', reason: 'error' });
  assert.deepEqual(await Promise.all([page.closed, redmi.closed, pixel.closed, server.exit]), [1001, 1001, 1001, 0]);
  assert.deepEqual(redmi.inbox, []);
});
