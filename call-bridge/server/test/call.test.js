import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { ID, NUMBER, openPage, openPhone, PHONE, settled, SHOWN, sleep, startCall, startPair, startServer } from './helpers.js';

const candidate = { candidate: 'candidate:1 1 udp 2122 192.0.2.7 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 };

// Sends a message on one side and expects exactly the same on the other.
async function relayed(from, to, type, body) {
  from.send(type, body);
  assert.deepEqual(await to.next(type), { type, ...body });
}

async function end(page, phone, callId, reason) {
  phone.send('call.state', { callId, state: 'ended', reason });
  return page.next('call.state');
}

test('a SIM call from hello to the far end hanging up', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const { build, user, login, logins, older, users, callers, ...hello } = await page.next('hello');
  assert.match(build, /^[\w-]{12}$/);
  assert.deepEqual(hello, { type: 'hello', phones: [], call: null, devices: [], unread: 0, seen: 0, bark: null, share: null, calls: [], missed: 0 });
  const phone = await openPhone(server);
  assert.deepEqual(await page.next('phones'), { type: 'phones', phones: [SHOWN] });

  const before = Date.now();
  const { callId, accepted, start } = await startCall(page, phone, { number: ' (010) 5550-1234 ', mode: 'sim' });
  assert.deepEqual({ ...accepted, iceServers: 0 }, { type: 'call.accepted', callId, mode: 'sim', iceServers: 0 });
  assert.deepEqual({ ...start, iceServers: 0 }, { type: 'call.start', callId, number: NUMBER, mode: 'sim', phoneMicMuted: false, iceServers: 0 });

  await relayed(page, phone, 'rtc.offer', { callId, sdp: 'v=0\r\noffer' });
  await relayed(page, phone, 'rtc.ice', { callId, candidate });
  await relayed(phone, page, 'rtc.answer', { callId, sdp: 'v=0\r\nanswer' });
  await relayed(phone, page, 'rtc.ice', { callId, candidate });
  for (const state of ['connecting', 'dialing', 'ringing']) await relayed(phone, page, 'call.state', { callId, state });

  phone.send('call.state', { callId, state: 'active' });
  const { activeAt, ...active } = await page.next('call.state');
  assert.deepEqual(active, { type: 'call.state', callId, state: 'active' });
  assert.ok(activeAt >= before && activeAt <= Date.now());

  await relayed(page, phone, 'call.phoneMic', { callId, muted: true });
  await relayed(phone, page, 'call.phoneMic', { callId, muted: true });
  await relayed(phone, page, 'call.stats', { callId, upLevel: 0.5, downLevel: 0, relay: true });

  const { call } = await (await openPage(server)).next('hello');
  assert.ok(call.startedAt >= before && call.startedAt <= activeAt);
  assert.deepEqual(call, {
    callId, dir: 'out', state: 'active', mode: 'sim', number: NUMBER, phone: ID, startedAt: call.startedAt, activeAt, phoneMicMuted: true, by: 'page',
  });

  const ended = await end(page, phone, callId, 'remote_hangup');
  assert.deepEqual(ended, { type: 'call.state', callId, state: 'ended', reason: 'remote_hangup', activeAt });
  const { calls } = await page.next('calls');
  assert.deepEqual([calls.length, calls[0].activeAt], [1, activeAt]);
  const later = await (await openPage(server)).next('hello');
  assert.deepEqual(later, { ...hello, build, phones: [SHOWN], calls, user, login, logins: later.logins, older, users: later.users, callers });
  assert.deepEqual([page.inbox, phone.inbox], [[], []], 'nothing else was sent');
});

test('a test call ignores the number and ends from the page', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId, accepted, start } = await startCall(page, phone, { number: '110', mode: 'test', phoneMicMuted: true });
  assert.deepEqual([accepted.mode, start.mode, start.number, start.phoneMicMuted], ['test', 'test', '', true]);
  assert.equal((await (await openPage(server)).next('hello')).call.phoneMicMuted, true);
  phone.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');

  page.send('call.hangup', { callId });
  assert.deepEqual(await phone.next('call.hangup'), { type: 'call.hangup', callId, reason: 'local_hangup' });
  await sleep(50);
  assert.equal(page.got('call.state').length, 0, 'not over before the phone says so');
  assert.equal((await end(page, phone, callId, 'local_hangup')).reason, 'local_hangup');
  await startCall(page, phone, { mode: 'test' });
});

test('the phone hears why it must hang up, once', async t => {
  const { page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  page.send('call.hangup', { callId });
  page.send('call.hangup', { callId });
  assert.deepEqual(await phone.next('call.hangup'), { type: 'call.hangup', callId, reason: 'local_hangup' });
  await settled(page);
  assert.equal(phone.got('call.hangup').length, 0);
  // The line can drop by itself at that very moment. The owner still sees what the owner did.
  assert.equal((await end(page, phone, callId, 'remote_hangup')).reason, 'local_hangup');
});

test('bad and emergency numbers never reach the phone', async t => {
  const { page, phone } = await startPair(t);
  const refused = {
    bad_number: [
      '', '12', '+12', '1'.repeat(21), '*21*10086#', '#31#10086', '10086#', '**21', '12+34', '++1234', '12a34', 'tel:10086',
      '10086,1', '10086;1', '１３８００１３８０００', undefined, null, 10086, ['10086'], {},
    ],
    emergency_number: [
      '110', '112', '119', '120', '122', '911', '999', '000', '995', '12110', '12395', '1 1-0', '(120)', '+110', '+86 110', '0086 119', '86120',
    ],
  };
  for (const [reason, numbers] of Object.entries(refused)) {
    for (const number of numbers) {
      page.send('call.start', { number, mode: 'sim' });
      assert.deepEqual(await page.next('call.rejected'), { type: 'call.rejected', reason }, JSON.stringify(number));
    }
  }
  assert.deepEqual(phone.inbox, []);

  const fine = {
    10086: '10086', 1101: '1101', '+86 138-0000-0000': '+8613800000000', '\u202a138 0000 0000\u202c': '13800000000',
    '（010）5550–1234': NUMBER, '[010] 5550 1234': NUMBER, [`+${'1'.repeat(20)}`]: `+${'1'.repeat(20)}`,
  };
  for (const [number, dialled] of Object.entries(fine)) {
    const { callId, start } = await startCall(page, phone, { number, mode: 'sim' });
    assert.equal(start.number, dialled);
    await end(page, phone, callId, 'no_answer');
  }
});

test('one call at a time, and only with a phone', async t => {
  const { page, phone, server } = await startPair(t);
  const second = await openPage(server);
  const { callId } = await startCall(page, phone);
  for (const from of [page, second]) {
    for (const mode of ['sim', 'test']) {
      from.send('call.start', { number: NUMBER, mode });
      assert.equal((await from.next('call.rejected')).reason, 'call_in_progress');
    }
  }
  assert.equal((await end(page, phone, callId, 'no_answer')).reason, 'no_answer');
  const { callId: next } = await startCall(second, phone);
  assert.notEqual(next, callId);
  await end(second, phone, next, 'not_connected');
  assert.deepEqual(await page.next('call.state'), { type: 'call.state', callId: next, state: 'ended', reason: 'not_connected' });

  phone.ws.close();
  assert.deepEqual(await page.next('phones'), { type: 'phones', phones: [] });
  page.send('call.start', { number: NUMBER, mode: 'sim' });
  assert.equal((await page.next('call.rejected')).reason, 'phone_offline');
});

test('a call goes out from the SIM that was chosen, or not at all', async t => {
  const { page, phone } = await startPair(t);
  const refused = async sim => {
    page.send('call.start', { number: NUMBER, mode: 'sim', sim });
    assert.equal((await page.next('call.rejected')).reason, 'no_sim', String(sim));
  };
  const called = async (sim, mode = 'sim') => {
    const { callId, start } = await startCall(page, phone, { number: NUMBER, mode, sim });
    await end(page, phone, callId, 'no_answer');
    return start.sim;
  };
  const hello = async (...sims) => {
    phone.send('phone.hello', { ...PHONE, sims });
    assert.deepEqual((await page.next('phones')).phones[0].sims, sims);
  };
  // An older daemon, which does not name them: as before.
  assert.equal(await called(undefined), undefined);
  await refused(2);
  await hello({ slot: 0, label: 'A' }, { slot: 1, label: 'B' });
  assert.equal(await called(undefined), undefined);

  const card = (id, slot) => ({ id, slot, label: 'A', number: '' });
  await hello(card(2, 0), card(5, 1));
  assert.deepEqual([await called(2), await called(5)], [2, 5]);
  await refused(undefined);
  await refused(3);
  assert.equal(await called(undefined, 'test'), undefined, 'a test needs none');
  await hello(card(2, 0));
  await refused(5);
  assert.equal(await called(undefined), undefined);

  const { callId } = await startCall(page, phone, { number: NUMBER, mode: 'sim', sim: 2 });
  assert.equal((await end(page, phone, callId, 'no_sim')).reason, 'no_sim', 'the phone knows better');
});

test('twenty SIM calls an hour; test calls are free', async t => {
  const { page, phone } = await startPair(t);
  const round = async mode => {
    const { callId } = await startCall(page, phone, { number: NUMBER, mode });
    await end(page, phone, callId, 'remote_hangup');
  };
  await round('test');
  for (let n = 0; n < 20; n++) await round('sim');
  page.send('call.start', { number: NUMBER, mode: 'sim' });
  assert.equal((await page.next('call.rejected')).reason, 'rate_limited');
  await round('test');
});

test('messages about another call change nothing', async t => {
  const { page, phone } = await startPair(t);
  const { callId: old } = await startCall(page, phone);
  const early = { state: 'ended', reason: 'error' };
  phone.send('call.state', { callId: 'no such call', ...early });
  phone.send('call.state', early);
  await end(page, phone, old, 'no_answer');
  await page.next('calls');
  phone.send('call.stats', { upLevel: 1, downLevel: 1 });

  const { callId } = await startCall(page, phone);
  for (const id of [old, undefined, null]) {
    page.send('call.hangup', { callId: id });
    page.send('call.resume', { callId: id });
    page.send('call.phoneMic', { callId: id, muted: false });
    page.send('rtc.offer', { callId: id, sdp: 'x' });
    page.send('rtc.ice', { callId: id, candidate });
    phone.send('call.state', { callId: id, ...early });
    phone.send('call.phoneMic', { callId: id, muted: false });
    phone.send('call.stats', { callId: id, upLevel: 1, downLevel: 1 });
    phone.send('rtc.answer', { callId: id, sdp: 'x' });
    phone.send('rtc.ice', { callId: id, candidate });
  }
  await settled(page);
  phone.send('call.state', { callId, state: 'dialing' });
  assert.deepEqual(await page.next('call.state'), { type: 'call.state', callId, state: 'dialing' });
  assert.deepEqual([page.inbox, phone.inbox], [[], []]);
});

test('states never go back, and a repeated one keeps its time', async t => {
  const { page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'active' });
  const first = await page.next('call.state');
  await sleep(20);
  for (const state of ['connecting', 'ringing', 'dialing', 'active']) phone.send('call.state', { callId, state });
  assert.deepEqual(await page.next('call.state'), first);
  assert.deepEqual(page.inbox, []);
  assert.equal((await end(page, phone, callId, 'something new')).reason, 'error', 'an unknown reason');
});

test('the phone says that it is busy', async t => {
  const { page, phone } = await startPair(t);
  phone.send('phone.hello', { ...PHONE, busy: true });
  assert.deepEqual(await page.next('phones'), { type: 'phones', phones: [{ ...SHOWN, busy: true }] });
  const { callId } = await startCall(page, phone);
  assert.equal((await end(page, phone, callId, 'phone_busy')).reason, 'phone_busy');
  phone.send('phone.hello', PHONE);
  phone.send('phone.hello', PHONE);
  assert.equal((await page.next('phones')).phones[0].busy, false);
  await settled(page);
  assert.equal(page.got('phones').length, 0, 'told only when it changes');
});

test('a second page can watch and hang up, but not take part', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  const second = await openPage(server);
  assert.equal((await second.next('hello')).call.callId, callId);
  second.send('rtc.offer', { callId, sdp: 'x' });
  second.send('rtc.ice', { callId, candidate });
  second.send('call.phoneMic', { callId, muted: false });
  await settled(second);
  assert.deepEqual(phone.inbox, []);

  phone.send('rtc.answer', { callId, sdp: 'x' });
  phone.send('call.state', { callId, state: 'dialing' });
  assert.equal((await second.next('call.state')).state, 'dialing');
  assert.equal(second.got('rtc.answer').length, 0);
  second.send('call.hangup', { callId });
  assert.equal((await phone.next('call.hangup')).reason, 'local_hangup');
});

test('a phone that never connects the voice is called off', async t => {
  const { page, phone } = await startPair(t, { connecting: 200 });
  const { callId } = await startCall(page, phone);
  assert.deepEqual(await phone.next('call.hangup'), { type: 'call.hangup', callId, reason: 'rtc_failed' });
  assert.equal((await end(page, phone, callId, 'rtc_failed')).reason, 'rtc_failed');

  const { callId: next } = await startCall(page, phone);
  phone.send('call.state', { callId: next, state: 'dialing' });
  await sleep(400);
  assert.equal(phone.got('call.hangup').length, 0, 'a call that got further is left alone');
});

test('TURN credentials as coturn expects them, one set for each side', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId, accepted, start } = await startCall(page, phone);
  for (const [side, { iceServers }] of [['c', accepted], ['p', start]]) {
    const [turn, stun] = iceServers;
    assert.equal(iceServers.length, 2);
    assert.deepEqual(Object.keys(turn), ['urls', 'username', 'credential']);
    assert.deepEqual(turn.urls, ['turn:turn.test:80?transport=tcp', 'turn:turn.test:3478?transport=udp']);
    assert.deepEqual(stun, { urls: ['stun:turn.test:3478'] });
    const [expiry, name] = turn.username.split(':');
    assert.equal(name, `${callId}-${side}`);
    assert.ok(Math.abs(expiry - Date.now() / 1000 - 3 * 3600) < 5);
    assert.equal(turn.credential, createHmac('sha1', server.turnSecret).update(turn.username).digest('base64'));
  }
});
