// Calls that come in, as the phones and the pages see them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ID, NUMBER, openPage, openPhone, PHONE, settled, sleep, startCall, startPair, startServer, until } from './helpers.js';

const CAN = { version: '1.2', sims: [{ id: 2, slot: 0, label: 'A', number: '', country: 'cn' }], can: ['incoming'] };
const id = letter => letter.repeat(32);
const ended = (callId, reason) => ({ type: 'call.state', callId, state: 'ended', reason });
const hangup = (callId, reason) => ({ type: 'call.hangup', callId, reason });
const taken = { type: 'call.rejected', callId: id('a'), reason: 'call_in_progress' };
const ring = (phone, callId, fields) => phone.send('call.incoming', { callId, number: NUMBER, sim: 2, at: Date.now(), ...fields });

async function openRinging(t, timers) {
  const { server, page, phone } = await startPair(t, timers);
  phone.send('phone.hello', { ...PHONE, ...CAN });
  await page.next('phones');
  ring(phone, id('a'));
  const { call } = await page.next('call.incoming');
  return { server, page, phone, call };
}

async function end(page, phone, callId, reason, shown = reason) {
  phone.send('call.state', { callId, state: 'ended', reason });
  assert.deepEqual(await page.next('call.state'), ended(callId, shown));
}

test('a call that comes in is shown on every page until it is over', async t => {
  const { server, page, phone, call } = await openRinging(t);
  assert.ok(Math.abs(Date.now() - call.startedAt) < 5000);
  assert.deepEqual(call, {
    callId: id('a'), dir: 'in', state: 'incoming', mode: 'sim', number: NUMBER, phone: ID, sim: 2, startedAt: call.startedAt, activeAt: null,
    phoneMicMuted: true, by: null,
  });
  const second = await openPage(server);
  assert.deepEqual((await second.next('hello')).call, call);
  page.send('call.start', { number: NUMBER, mode: 'sim' });
  assert.equal((await page.next('call.rejected')).reason, 'call_in_progress');

  await end(page, phone, id('a'), 'missed');
  assert.deepEqual(await second.next('call.state'), ended(id('a'), 'missed'));
  assert.equal((await (await openPage(server)).next('hello')).call, null);
  await startCall(page, phone, { number: NUMBER, mode: 'sim', sim: 2 });
  assert.deepEqual(phone.inbox, []);
  assert.ok(!server.out.includes(NUMBER) && server.out.includes('打进来，手机 fake-phone-1，号码 *********34'));
});

test('the number can come later, or never', async t => {
  const { page, phone } = await startPair(t);
  phone.send('phone.hello', { ...PHONE, ...CAN });
  ring(phone, id('b'), { number: '', sim: null });
  const { call } = await page.next('call.incoming');
  assert.deepEqual([call.number, call.sim], ['', undefined]);
  ring(phone, id('b'), { number: '', sim: null });
  ring(phone, id('b'), { number: '95588', sim: null });
  assert.deepEqual(await page.next('call.incoming'), { type: 'call.incoming', call: { ...call, number: '95588' } });
  await end(page, phone, id('b'), 'missed');
  assert.deepEqual(page.got('call.incoming'), []);
});

test('it can be declined on any page', async t => {
  const { server, page, phone } = await openRinging(t);
  const second = await openPage(server);
  second.send('call.hangup', { callId: id('a') });
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('a'), 'rejected'));
  page.send('call.hangup', { callId: id('a') });
  await end(page, phone, id('a'), 'rejected');
  ring(phone, id('a')); // the phone had not got to it yet
  await settled(page);
  assert.deepEqual([page.got('call.incoming'), phone.inbox], [[], []]);
});

test('what only the phone can know counts more than what somebody has asked for', async t => {
  const { page, phone } = await openRinging(t);
  page.send('call.hangup', { callId: id('a') });
  await phone.next('call.hangup');
  await end(page, phone, id('a'), 'taken');
  ring(phone, id('b'));
  await page.next('call.incoming');
  await end(page, phone, id('b'), 'rejected'); // by somebody at the phone
});

test('neither a page nor a hang-up of the page takes part in it otherwise', async t => {
  const { page, phone } = await openRinging(t, { clientWait: 100 });
  page.send('call.resume', { callId: id('a') });
  page.send('rtc.offer', { callId: id('a'), sdp: 'x' });
  page.send('call.phoneMic', { callId: id('a'), muted: false });
  await settled(page);
  page.ws.terminate();
  await sleep(200);
  assert.deepEqual(phone.inbox, [], 'and nobody waits for a page that has gone');
});

test('a page takes the call, and has it from then on', async t => {
  const { server, page, phone, call } = await openRinging(t);
  const second = await openPage(server);
  await second.next('hello');
  page.send('call.answer', { callId: id('a') });
  const accepted = await page.next('call.accepted'), answer = await phone.next('call.answer');
  assert.deepEqual([accepted.callId, accepted.mode, Object.keys(answer)], [id('a'), 'sim', ['type', 'callId', 'iceServers']]);
  assert.match(accepted.iceServers[0].username, /-c$/);
  assert.match(answer.iceServers[0].username, /-p$/);
  for (const one of [page, second]) assert.deepEqual(await one.next('call.incoming'), { type: 'call.incoming', call: { ...call, by: 'page' } });

  second.send('rtc.offer', { callId: id('a'), sdp: 'not mine' });
  page.send('rtc.offer', { callId: id('a'), sdp: 'offer' });
  assert.equal((await phone.next('rtc.offer')).sdp, 'offer');
  second.send('call.answer', { callId: id('a') });
  assert.deepEqual(await second.next('call.rejected'), taken);
  phone.send('rtc.answer', { callId: id('a'), sdp: 'answer' });
  assert.equal((await page.next('rtc.answer')).sdp, 'answer');
  phone.send('call.state', { callId: id('a'), state: 'active' });
  assert.equal((await second.next('call.state')).state, 'active');
  const { activeAt } = await page.next('call.state');
  assert.ok(Math.abs(Date.now() - activeAt) < 5000);
  assert.deepEqual((await (await openPage(server)).next('hello')).call, { ...call, by: 'page', state: 'active', activeAt });
  page.send('call.phoneMic', { callId: id('a'), muted: false });
  await phone.next('call.phoneMic');
  page.send('call.hangup', { callId: id('a') });
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('a'), 'local_hangup'));
  assert.deepEqual([second.got('rtc.answer'), phone.inbox], [[], []]);
});

// Its connection was gone before it had heard that it has the call.
for (const noticed of [true, false]) test(`a page asks again for the call it has, and the server has ${noticed ? '' : 'not '}noticed that it was away`, async t => {
  const { server, page, phone, call } = await openRinging(t, { clientWait: 200 });
  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  if (noticed) page.ws.terminate();
  await sleep(50);
  const back = await openPage(server);
  assert.equal((await back.next('hello')).call.by, 'page');
  back.send('call.answer', { callId: id('a') });
  await back.next('call.accepted');
  assert.deepEqual(await back.next('call.incoming'), { type: 'call.incoming', call: { ...call, by: 'page' } });
  await phone.next('call.answer');
  if (!noticed) {
    assert.deepEqual(await page.next('call.rejected'), taken, 'if it was another page after all, this one knows');
    page.send('call.answer', { callId: id('a') });
    assert.deepEqual(await page.next('call.rejected'), taken, 'a request that was held up on the old connection takes nothing away');
  }
  back.send('rtc.offer', { callId: id('a'), sdp: 'mine' });
  assert.equal((await phone.next('rtc.offer')).sdp, 'mine');
  if (!noticed) page.ws.terminate();
  await sleep(300);
  assert.deepEqual([phone.inbox, back.got('call.rejected')], [[], []], 'nobody waits for the first one');
});

test('too late to take it', async t => {
  const { page, phone } = await openRinging(t);
  page.send('call.hangup', { callId: id('a') });
  const late = { type: 'call.rejected', callId: id('a'), reason: 'missed' };
  page.send('call.answer', { callId: id('a') });
  assert.deepEqual(await page.next('call.rejected'), late, 'it has been declined');
  await end(page, phone, id('a'), 'rejected');
  page.send('call.answer', { callId: id('a') });
  assert.deepEqual(await page.next('call.rejected'), late, 'it is over');
  const { callId } = await startCall(page, phone, { number: NUMBER, mode: 'sim', sim: 2 });
  page.send('call.answer', { callId });
  assert.deepEqual(await page.next('call.rejected'), { ...late, callId }, 'one that goes out');
});

test('the way for the sound fails: the call that still rings comes back with another id', async t => {
  const { page, phone } = await openRinging(t, { answer: 100 });
  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  await end(page, phone, id('a'), 'rtc_failed');
  await page.next('call.incoming');
  ring(phone, id('b'));
  const { call } = await page.next('call.incoming');
  assert.deepEqual([call.callId, call.by], [id('b'), null]);
  page.send('call.answer', { callId: id('b') });
  assert.deepEqual(await phone.next('call.answer').then(({ callId }) => callId), id('b'));
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('b'), 'rtc_failed'), 'the phone does not say what has become of it');
});

test('the phone loses its connection just then: all of it is said again', async t => {
  const { server, page, phone } = await openRinging(t);
  phone.ws.terminate();
  await page.next('phones');
  page.send('call.answer', { callId: id('a') });
  await page.next('call.accepted');
  page.send('rtc.offer', { callId: id('a'), sdp: 'old' });
  page.send('rtc.ice', { callId: id('a'), candidate: { candidate: 'old' } });
  page.send('rtc.offer', { callId: id('a'), sdp: 'new' });
  page.send('rtc.ice', { callId: id('a'), candidate: { candidate: 'new' } });
  await settled(page);
  for (let n = 0; n < 2; n++) {
    const back = await openPhone(server, { hello: CAN });
    ring(back, id('a'));
    await back.next('rtc.ice');
    assert.deepEqual(back.inbox.map(({ type, sdp }) => [type, sdp]), [['call.answer', undefined], ['rtc.offer', 'new']]);
    back.ws.terminate();
  }
  const last = await openPhone(server, { hello: CAN });
  last.send('call.state', { callId: id('a'), state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  assert.deepEqual(last.inbox, [], 'it has them');
});

test('the phone comes back late: it gets its time to answer', async t => {
  const { server, page, phone } = await openRinging(t, { answer: 400 });
  phone.ws.terminate();
  page.send('call.answer', { callId: id('a') });
  await page.next('call.accepted');
  await sleep(300);
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('a'));
  await sleep(250);
  assert.deepEqual(back.got('call.hangup'), []);
  assert.deepEqual(await back.next('call.hangup'), hangup(id('a'), 'rtc_failed'));
});

test('the page that has taken it goes away', async t => {
  const { server, page, phone } = await openRinging(t, { clientWait: 300 });
  page.send('call.answer', { callId: id('a') });
  await phone.next('call.answer');
  page.ws.terminate();
  await sleep(100);
  const back = await openPage(server);
  assert.equal((await back.next('hello')).call.by, 'page');
  back.send('call.resume', { callId: id('a') });
  back.send('rtc.offer', { callId: id('a'), sdp: 'again' });
  assert.equal((await phone.next('rtc.offer')).sdp, 'again');
  await sleep(350);
  assert.deepEqual(phone.inbox, []);
  back.ws.terminate();
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('a'), 'client_lost'));
});

test('hung up before the phone has answered', async t => {
  const { page, phone } = await openRinging(t);
  page.send('call.answer', { callId: id('a') });
  page.send('call.hangup', { callId: id('a') });
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('a'), 'local_hangup'));
  await end(page, phone, id('a'), 'missed'); // the caller was quicker
});

test('the owner hangs up when it has already been given up: the phone hears of that', async t => {
  const { server, page, phone } = await openRinging(t, { answer: 50 });
  phone.ws.terminate();
  page.send('call.answer', { callId: id('a') });
  await sleep(150);
  page.send('call.hangup', { callId: id('a') });
  await settled(page);
  const back = await openPhone(server, { hello: CAN });
  assert.deepEqual(await back.next('call.hangup'), hangup(id('a'), 'local_hangup'));
  page.send('call.hangup', { callId: id('a'), error: 'Timeout' });
  await end(page, back, id('a'), 'rejected', 'local_hangup');
  assert.deepEqual(back.inbox, []);
});

test('a page that cannot take it after all does not decline it', async t => {
  const { page, phone } = await openRinging(t);
  page.send('call.answer', { callId: id('a') });
  page.send('call.hangup', { callId: id('a'), error: 'NotSupportedError' });
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('a'), 'rtc_failed'));
  await end(page, phone, id('a'), 'rtc_failed');
  ring(phone, id('b'));
  page.send('call.answer', { callId: id('b') });
  await phone.next('call.answer');
  phone.send('call.state', { callId: id('b'), state: 'active' });
  await page.next('call.state');
  page.send('call.hangup', { callId: id('b'), error: 'OperationError' });
  assert.deepEqual(await phone.next('call.hangup'), hangup(id('b'), 'local_hangup'), 'one that is on has to end');
});

test('the phone need not ring while the owner looks at the call', async t => {
  const { server, page, phone } = await openRinging(t);
  const silence = { type: 'call.silence', callId: id('a') };
  page.send('call.silence', { callId: id('b') });
  page.send('call.silence', { callId: id('a') });
  await settled(page);
  assert.deepEqual(phone.inbox, [silence]);
  phone.ws.terminate();
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('a'));
  assert.deepEqual(await back.next('call.silence'), silence, 'it may not have got that');
  page.send('call.answer', { callId: id('a') });
  await back.next('call.answer');
  back.inbox = [];
  page.send('call.silence', { callId: id('a') });
  await settled(page);
  assert.deepEqual(back.inbox, []);
});

test('two phones ring: the first comes first, then the other one if it still rings', async t => {
  const { server, page, phone } = await openRinging(t);
  const other = await openPhone(server, { id: 'other-phone', hello: { model: 'Other', ...CAN } });
  ring(other, id('b'), { number: '95588' });
  await settled(page);
  assert.deepEqual(page.got('call.incoming'), []);
  await end(page, phone, id('a'), 'missed');
  const { call } = await page.next('call.incoming');
  assert.deepEqual([call.callId, call.phone, call.number], [id('b'), 'other-phone', '95588']);

  ring(phone, id('c'));
  phone.send('call.state', { callId: id('c'), state: 'ended', reason: 'missed' });
  ring(phone, id('d'));
  phone.ws.terminate(); // nobody knows whether that one still rings
  await sleep(50);
  await end(page, other, id('b'), 'missed');
  await settled(page);
  assert.deepEqual(page.got('call.incoming'), []);
});

test('somebody calls while the page has a call: it is offered afterwards', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  const other = await openPhone(server, { id: 'other-phone', hello: { model: 'Other', ...CAN } });
  ring(other, id('b'));
  await settled(page);
  assert.deepEqual(page.got('call.incoming'), []);
  await end(page, phone, callId, 'no_answer');
  assert.equal((await page.next('call.incoming')).call.callId, id('b'));
});

test('the phone loses its connection while it rings', async t => {
  const { server, page, phone } = await openRinging(t, { phoneWait: 300, report: 100 });
  phone.ws.terminate();
  await sleep(50);
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('a'));
  await sleep(200);
  assert.deepEqual(page.got('call.state'), [], 'nothing has happened');

  back.ws.terminate();
  assert.deepEqual(await page.next('call.state'), ended(id('a'), 'phone_lost'));
  const again = await openPhone(server, { hello: CAN });
  ring(again, id('a'));
  assert.equal((await page.next('call.incoming')).call.callId, id('a'), 'it still rings, so it is offered again');
  assert.deepEqual(again.inbox, [], 'and has not been declined');

  again.ws.terminate();
  await openPhone(server, { hello: CAN });
  assert.deepEqual(await page.next('call.state'), ended(id('a'), 'phone_lost'), 'back without it');
});

test('a daemon that has been started again names the same call anew', async t => {
  const { server, page, phone } = await openRinging(t);
  phone.ws.terminate();
  const back = await openPhone(server, { hello: CAN });
  ring(back, id('b'));
  assert.deepEqual(await page.next('call.state'), ended(id('a'), 'error'));
  assert.equal((await page.next('call.incoming')).call.callId, id('b'));
});

test('a server that stops leaves a call that only rings alone', async t => {
  const { server, page, phone } = await openRinging(t);
  server.child.kill('SIGTERM');
  assert.equal(await page.closed, 1001);
  assert.equal(await phone.closed, 1001);
  assert.deepEqual(phone.inbox, []);
  assert.equal(await server.exit, 0);
});

test('why a page has given up is logged in one word', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  page.send('call.hangup', { callId, error: 'NotAllowedError' });
  await until(() => server.out.includes('网页放弃了：NotAllowedError'), 'the log');
  await end(page, phone, callId, 'local_hangup');
  const next = await startCall(page, phone);
  page.send('call.hangup', { callId: next.callId, error: 'some text\nwith more in it' });
  await end(page, phone, next.callId, 'local_hangup');
  assert.equal(server.out.split('网页放弃了').length, 2);
});
