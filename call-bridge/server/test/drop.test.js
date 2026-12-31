import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectPhone, openPage, openPhone, PHONE, settled, SHOWN, sleep, startCall, startPair } from './helpers.js';

const ended = (callId, reason) => ({ type: 'call.state', callId, state: 'ended', reason });
const hangup = (callId, reason) => ({ type: 'call.hangup', callId, reason });

test('the page drops and takes the call back in time', async t => {
  const { server, page, phone } = await startPair(t, { clientWait: 400 });
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'ringing' });
  await page.next('call.state');
  page.ws.terminate();
  await page.closed;

  const back = await openPage(server);
  assert.equal((await back.next('hello')).call.state, 'ringing');
  phone.send('call.state', { callId, state: 'active' });
  assert.equal((await back.next('call.state')).state, 'active', 'heard even before it resumes');
  back.send('call.resume', { callId });
  back.send('rtc.offer', { callId, sdp: 'new path' });
  assert.equal((await phone.next('rtc.offer')).sdp, 'new path');
  phone.send('rtc.answer', { callId, sdp: 'fine' });
  assert.equal((await back.next('rtc.answer')).sdp, 'fine');

  await sleep(600);
  assert.deepEqual([phone.inbox, back.inbox], [[], []], 'the call goes on');
});

test('the page drops and stays away', async t => {
  const { server, page, phone } = await startPair(t, { clientWait: 300 });
  const { callId } = await startCall(page, phone);
  const gone = performance.now();
  page.ws.terminate();
  const other = await openPage(server);
  assert.equal((await other.next('hello')).call.callId, callId, 'seeing the call is not taking it');
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'client_lost'));
  assert.ok(performance.now() - gone > 280);
  phone.send('call.state', { callId, state: 'ended', reason: 'client_lost' });
  assert.deepEqual(await other.next('call.state'), ended(callId, 'client_lost'));
});

test('a page that comes back before its old connection is seen to be dead', async t => {
  const { server, page, phone } = await startPair(t, { clientWait: 200 });
  const { callId } = await startCall(page, phone);
  const back = await openPage(server);
  back.send('call.resume', { callId });
  await settled(back);
  page.send('call.resume', { callId }); // these were held up
  page.send('rtc.offer', { callId, sdp: 'late' });
  await settled(page);
  page.ws.terminate();
  await page.closed;
  await sleep(400);
  assert.deepEqual(phone.inbox, [], 'the old connection no longer matters');
  phone.send('rtc.answer', { callId, sdp: 'x' });
  await back.next('rtc.answer');
  back.ws.terminate();
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'client_lost'), 'the new one does');
});

test('the phone drops and returns in time', async t => {
  const { server, page, phone } = await startPair(t, { phoneWait: 400 });
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'dialing' });
  await page.next('call.state');
  phone.ws.terminate();
  assert.deepEqual(await page.next('phones'), { type: 'phones', phones: [] });

  const back = await openPhone(server);
  assert.deepEqual(await page.next('phones'), { type: 'phones', phones: [SHOWN] });
  await sleep(600);
  back.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  assert.deepEqual([page.inbox, back.inbox], [[], []]);
});

test('the phone drops, stays away, and hears the hang-up when it does return', async t => {
  const { server, page, phone } = await startPair(t, { phoneWait: 300 });
  const { callId } = await startCall(page, phone);
  const gone = performance.now();
  phone.ws.terminate();
  assert.deepEqual(await page.next('call.state'), ended(callId, 'phone_lost'));
  assert.ok(performance.now() - gone > 280);
  assert.equal((await (await openPage(server)).next('hello')).call, null);

  const back = await openPhone(server);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'phone_lost'));
  back.send('call.state', { callId, state: 'ended', reason: 'phone_lost' });
  back.ws.close();
  await back.closed;
  const again = await openPhone(server);
  const { callId: next } = await startCall(page, again);
  assert.notEqual(next, callId);
  assert.deepEqual(again.inbox, [], 'told once');
  assert.equal(page.got('call.state').length, 0);
});

test('a phone that comes back without the call has lost it', async t => {
  const { server, page, phone } = await startPair(t, { report: 300 });
  const { callId } = await startCall(page, phone);
  phone.ws.terminate();
  await page.next('phones');
  const back = await openPhone(server);
  await page.next('phones');
  const greeted = performance.now();
  assert.deepEqual(await page.next('call.state'), ended(callId, 'phone_lost'));
  assert.ok(performance.now() - greeted > 250);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'phone_lost'), 'in case it does have it');
  const { callId: next } = await startCall(page, back);
  back.send('call.state', { callId: next, state: 'connecting' });
  await sleep(500);
  assert.deepEqual([page.got('call.state').map(m => m.state), back.inbox], [['connecting'], []], 'the next call is not affected');
});

test('a phone that is slow to say hello keeps its call', async t => {
  const { server, page, phone } = await startPair(t, { report: 200, phoneWait: 2000 });
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'active' });
  await page.next('call.state');
  phone.ws.pause();       // its new connection replaces this one
  const back = await connectPhone(server);
  await sleep(500);
  back.send('phone.hello', PHONE);
  back.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  await sleep(400);
  assert.deepEqual([page.inbox, back.inbox], [[], []]);
});

test('a phone that connects twice in a row keeps its call', async t => {
  const { server, page, phone } = await startPair(t, { report: 400, phoneWait: 2000 });
  const { callId } = await startCall(page, phone);
  phone.ws.terminate();
  await page.next('phones');
  await openPhone(server); // This connection dies before it has named the call.
  await page.next('phones');
  const back = await connectPhone(server);
  await sleep(600);
  back.send('phone.hello', PHONE);
  back.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  assert.deepEqual([page.inbox, back.inbox], [[], []]);
});

test('a phone that never says hello has lost its call, too', async t => {
  const { server, page, phone } = await startPair(t, { phoneWait: 300 });
  const { callId } = await startCall(page, phone);
  phone.ws.pause();
  const back = await connectPhone(server);
  assert.deepEqual(await page.next('call.state'), ended(callId, 'phone_lost'));
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'phone_lost'));
});

test('the time to connect starts again when the phone is back', async t => {
  const { server, page, phone } = await startPair(t, { connecting: 400, phoneWait: 2000, hangup: 100 });
  const { callId } = await startCall(page, phone);
  phone.ws.terminate();
  await page.next('phones');
  await sleep(600);
  assert.equal(page.got('call.state').length, 0, 'it cannot connect while it is away');
  const back = await openPhone(server);
  back.send('call.state', { callId, state: 'connecting' });
  await page.next('phones');
  assert.equal((await page.next('call.state')).state, 'connecting');
  await sleep(200);
  assert.deepEqual(back.inbox, []);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'rtc_failed'));
});

test('a phone with a call that nobody knows is told to hang up', async t => {
  const { server, page, phone } = await startPair(t);
  const callId = '00000000-0000-4000-8000-000000000000';
  phone.send('call.state', { callId, state: 'ended', reason: 'error' });
  phone.send('call.stats', { callId, upLevel: 0, downLevel: 0, relay: false });
  phone.send('call.state', { callId, state: 'active' });
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'error'));

  const { callId: next } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'ringing' });
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'error'), 'also while there is another call');
  phone.send('call.state', { callId: next, state: 'active' });
  assert.equal((await page.next('call.state')).callId, next);
  assert.deepEqual([page.inbox, phone.inbox, server.err], [[], [], '']);
});

test('hanging up while the phone is away reaches it when it returns', async t => {
  const { server, page, phone } = await startPair(t, { phoneWait: 2000, hangup: 2000 });
  const { callId } = await startCall(page, phone);
  phone.ws.terminate();
  await page.next('phones');
  page.send('call.hangup', { callId });
  await settled(page);
  assert.equal(page.got('call.state').length, 0, 'nobody has confirmed it');
  const back = await openPhone(server);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'local_hangup'));
  back.send('call.state', { callId, state: 'ended', reason: 'local_hangup' });
  assert.deepEqual(await page.next('call.state'), ended(callId, 'local_hangup'));
});

test('a hang-up lost with a dying connection is repeated on the next one', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  phone.ws.pause();
  page.send('call.hangup', { callId });
  await settled(page);
  const back = await openPhone(server);
  assert.deepEqual(await back.next('call.hangup'), hangup(callId, 'local_hangup'));
});

test('a phone that does not confirm cannot block the next call', async t => {
  const { page, phone } = await startPair(t, { hangup: 250 });
  const { callId } = await startCall(page, phone);
  page.send('call.hangup', { callId });
  assert.deepEqual(await page.next('call.state'), ended(callId, 'local_hangup'));
  phone.inbox.length = 0;
  const { callId: next } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'ended', reason: 'local_hangup' });
  phone.send('call.state', { callId: next, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  assert.deepEqual(phone.inbox, []);
  page.send('call.hangup', { callId: next });
  assert.deepEqual(await phone.next('call.hangup'), hangup(next, 'local_hangup'), 'and the next one can be ended');
});

test('a page that gives up later than the server does not make the next call wait longer', async t => {
  const { page, phone } = await startPair(t, { connecting: 100, hangup: 400 });
  const { callId } = await startCall(page, phone);
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'rtc_failed'));
  page.send('call.hangup', { callId, error: 'Timeout' });
  assert.deepEqual(await page.next('call.state'), ended(callId, 'rtc_failed'), 'the first reason stays');
  assert.deepEqual(phone.inbox, [], 'and the wait does not start again');
});

test('nothing left over from one call touches the next', async t => {
  const { server, page, phone } = await startPair(t, { hangup: 250, clientWait: 250, phoneWait: 250, connecting: 250 });
  const { callId } = await startCall(page, phone);
  page.ws.terminate();
  phone.ws.terminate();
  await Promise.all([page.closed, phone.closed]);
  const [pageBack, phoneBack] = [await openPage(server), await openPhone(server)];
  pageBack.send('call.hangup', { callId });
  await phoneBack.next('call.hangup');
  phoneBack.send('call.state', { callId, state: 'ended', reason: 'local_hangup' });
  assert.deepEqual(await pageBack.next('call.state'), ended(callId, 'local_hangup'));

  const { callId: next } = await startCall(pageBack, phoneBack);
  phoneBack.send('call.state', { callId: next, state: 'active' });
  await pageBack.next('call.state');
  await sleep(500);
  assert.deepEqual(phoneBack.inbox, []);
  assert.equal(pageBack.got('call.state').length, 0);
  assert.deepEqual([server.child.exitCode, server.err], [null, '']);
});

test('an unconfirmed hang-up is repeated once, a late confirmation settles it', async t => {
  const { server, page, phone } = await startPair(t, { hangup: 150 });
  const { callId } = await startCall(page, phone);
  page.send('call.hangup', { callId });
  await page.next('call.state');
  const second = await openPhone(server);
  assert.deepEqual(await second.next('call.hangup'), hangup(callId, 'local_hangup'));
  const third = await openPhone(server);

  const { callId: next } = await startCall(page, third);
  page.send('call.hangup', { callId: next });
  await page.next('call.state');
  await third.next('call.hangup');
  third.send('call.state', { callId: next, state: 'ended', reason: 'local_hangup' });
  third.send('phone.hello', { ...PHONE, busy: true });
  await page.next('phones');
  const fourth = await openPhone(server);
  await page.next('phones');
  assert.deepEqual([third.inbox, fourth.inbox, page.inbox.filter(m => m.type !== 'calls')], [[], [], []]);
});

test('a newer phone connection replaces the older one, also during a call', async t => {
  const { server, page, phone } = await startPair(t, { phoneWait: 200 });
  const { callId } = await startCall(page, phone);
  phone.ws.pause(); // it has not noticed yet
  const newer = await openPhone(server);
  await settled(page);
  phone.send('call.state', { callId, state: 'ended', reason: 'error' });
  phone.send('phone.hello', { ...PHONE, model: 'old' });
  await sleep(50);
  phone.ws.resume();
  assert.equal(await phone.closed, 4000);
  await sleep(300);
  newer.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  assert.deepEqual(page.inbox, [], 'the page saw neither an outage nor the old connection');
  page.send('rtc.offer', { callId, sdp: 'x' });
  await newer.next('rtc.offer');
  assert.equal(newer.ws.readyState, 1);
});

test('no call outlasts the limit', async t => {
  const { page, phone } = await startPair(t, { callLimit: 300 });
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'active' });
  const { activeAt } = await page.next('call.state');
  assert.deepEqual(await phone.next('call.hangup'), hangup(callId, 'time_limit'));
  phone.send('call.state', { callId, state: 'ended', reason: 'time_limit' });
  assert.deepEqual(await page.next('call.state'), { ...ended(callId, 'time_limit'), activeAt });
});

test('a page can ask whether its connection is still alive', async t => {
  const { page } = await startPair(t);
  page.send('ping');
  assert.deepEqual(await page.next('pong'), { type: 'pong' });
});

test('both sides are pinged, and a silent one is dropped', async t => {
  const { server, page, phone } = await startPair(t, { ping: 50, silent: 300 });
  const pings = { page: 0, phone: 0 };
  page.ws.on('ping', () => pings.page++);
  phone.ws.on('ping', () => pings.phone++);
  const silentPage = await openPage(server, { autoPong: false });
  assert.equal(await silentPage.closed, 1006);
  await sleep(300);
  assert.deepEqual([page.ws.readyState, phone.ws.readyState], [1, 1], 'answering pings is enough');
  assert.ok(pings.page >= 5 && pings.phone >= 5);

  const silentPhone = await openPhone(server, { autoPong: false });
  assert.equal(await phone.closed, 4000);
  assert.equal(await silentPhone.closed, 1006);
  assert.equal((await page.next('phones')).phones.length, 0);
});
