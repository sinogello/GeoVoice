import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { ID, login, openPage, openPhone, PHONE, request, settled, startCall, startPair, until } from './helpers.js';

const LIMIT = 64 * 1024;
const alive = async server => assert.equal((await request(server, 'GET', '/healthz')).body, 'ok');
const offer = (callId, size) => {
  const shell = JSON.stringify({ type: 'rtc.offer', callId, sdp: '' }).length;
  return JSON.stringify({ type: 'rtc.offer', callId, sdp: 'x'.repeat(size - shell) });
};

test('64 KB is accepted, one byte more closes the connection', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  page.ws.send(offer(callId, LIMIT));
  assert.ok((await phone.next('rtc.offer')).sdp.length > LIMIT - 200);
  page.ws.send(offer(callId, LIMIT + 1));
  assert.equal(await page.closed, 1009);
  phone.ws.send(offer(callId, LIMIT * 4));
  assert.equal(await phone.closed, 1009);
  await alive(server);

  // An oversized message is a dropped connection like any other: the call can be taken back.
  const [back, phoneBack] = [await openPage(server), await openPhone(server)];
  back.send('call.resume', { callId });
  back.send('rtc.offer', { callId, sdp: 'again' });
  assert.equal((await phoneBack.next('rtc.offer')).sdp, 'again');
});

test('malformed and unknown messages are ignored, and logged without content', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  const common = [
    '', 'marker', '{"type":"call.hangup"', '{"type":"call.start","number":"01055501234"', 'null', '5', '"call.hangup"', '[]', '[{"type":"call.hangup"}]',
    '{}', '{"type":null}', '{"type":5}', '{"type":{}}', '{"type":"marker"}', '{"type":"__proto__"}', '{"type":"toString"}', '{"type":"constructor"}',
    '{"type":"hello"}', '{"type":{"toString":5}}', '{"type":["marker"]}', Buffer.from(JSON.stringify({ type: 'call.hangup', callId })), Buffer.from([0, 255, 1]),
  ];
  const fromPage = [
    { type: 'call.start' }, { type: 'call.start', number: '01055501234' }, { type: 'call.start', number: '01055501234', mode: 'marker' },
    { type: 'call.phoneMic', callId }, { type: 'call.phoneMic', callId, muted: 'marker' }, { type: 'rtc.offer', callId, sdp: { marker: 1 } },
    { type: 'rtc.offer', callId }, { type: 'rtc.ice', callId }, { type: 'rtc.ice', callId, candidate: 'marker' },
    { type: 'phone.hello', model: 'marker' }, { type: 'call.state', callId, state: 'ended' }, { type: 'rtc.answer', callId, sdp: 'marker' },
  ];
  const fromPhone = [
    { type: 'call.state', callId }, { type: 'call.state', callId, state: 'marker' }, { type: 'call.state', callId, state: 5 },
    { type: 'call.phoneMic', callId, muted: 1 }, { type: 'call.stats', callId }, { type: 'call.stats', callId, upLevel: 'marker', downLevel: 1 },
    { type: 'rtc.answer', callId }, { type: 'rtc.ice', callId, candidate: 5 }, { type: 'rtc.offer', callId, sdp: 'marker' },
    { type: 'call.start', number: '01055501234', mode: 'sim' }, { type: 'call.hangup', callId }, { type: 'call.resume', callId },
    { type: 'call.incoming', callId, number: '01055501234' }, { type: 'call.incoming', callId: 'a'.repeat(32) },
    { type: 'call.incoming', callId: 'a'.repeat(32), number: '01055501234', sim: 'marker' }, { type: 'call.answer', callId },
  ];
  const raw = m => (typeof m === 'string' || Buffer.isBuffer(m) ? m : JSON.stringify(m));
  for (const m of [...common, ...fromPage]) page.ws.send(raw(m));
  for (const m of [...common, ...fromPhone]) phone.ws.send(raw(m));

  await settled(page);
  phone.send('phone.hello', { ...PHONE, busy: true });
  assert.equal((await page.next('phones')).phones[0].busy, true);
  assert.deepEqual([page.inbox, phone.inbox], [[], []]);
  assert.deepEqual([page.ws.readyState, phone.ws.readyState], [1, 1]);
  const lines = who => server.out.split(`忽略了${who}发来的一条无法识别的消息\n`).length - 1;
  await until(() => lines('手机') === common.length + fromPhone.length, 'the log');
  assert.equal(lines('网页'), common.length + fromPage.length);
  assert.doesNotMatch(server.out + server.err, /marker|01055501234/);

  page.send('call.hangup', { callId });
  await phone.next('call.hangup');
});

test('a message that breaks its handler does not break the server', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  const deep = `${'['.repeat(30_000)}${']'.repeat(30_000)}`; // too deep to be written out again
  page.ws.send(`{"type":"rtc.ice","callId":"${callId}","candidate":${deep}}`);
  page.send('rtc.offer', { callId, sdp: 'next' });
  assert.equal((await phone.next('rtc.offer')).sdp, 'next');
  assert.match(server.err, /^出错 RangeError .*pages\.js/);
  assert.ok(!server.err.includes('[['));
});

test('a phone.hello with odd contents still brings the phone online', async t => {
  const { server, page, phone } = await startPair(t);
  phone.send('phone.hello', { id: 'made up', model: { toString: 5 }, sims: 'x', busy: 'yes', extra: 1 });
  assert.deepEqual((await page.next('phones')).phones, [{ id: ID, model: '', version: '', sims: [], busy: false, can: [], own: false }]);

  // What is too deep to be written out again would stop every page that comes later, and the server with it.
  const deep = `${'['.repeat(30_000)}${']'.repeat(30_000)}`;
  const sim = '{"id":1,"slot":0,"label":"卡 1"';
  for (const [n, odd] of [`"version":${deep},"sims":[${sim}}]`, `"sims":[${sim},"number":${deep}}]`, `"sims":[${sim},"x":${deep}}]`, `"sims":[null,${sim}}],"can":[${deep}]`, `"sims":[${deep}]`].entries()) {
    phone.ws.send(`{"type":"phone.hello","model":"Redmi ${n}",${odd}}`);
    const phones = [{ id: ID, model: `Redmi ${n}`, version: '', sims: n < 4 ? [{ id: 1, slot: 0, label: '卡 1' }] : [{}], busy: false, can: [], own: false }];
    assert.deepEqual((await page.next('phones')).phones, phones);
    assert.deepEqual((await (await openPage(server)).next('hello')).phones, phones);
  }
  await alive(server);
});

test('broken connections do not bring the server down', async t => {
  const { server, page, phone } = await startPair(t);
  const upgrade = `GET /ws/phone HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer ${server.token}\r\n`
    + 'X-Forwarded-For: 192.0.2.50\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
  const texts = [
    upgrade, upgrade.replace(server.token, 'wrong'), upgrade.replace('Sec-WebSocket-Key', 'X'), upgrade.replace('/ws/phone', '/ws/client'),
    'POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\n{"code":', 'GET / HTTP/1.1\r\nHost: x\r\n\r\n', '\0\0\0\0', '',
  ];
  await Promise.all(texts.map(text => new Promise(resolve => {
    const socket = net.connect(server.port, '127.0.0.1', () => socket.write(text || ' ', () => socket.resetAndDestroy()));
    socket.on('error', () => {}).on('close', resolve);
  })));
  await new Promise(resolve => setTimeout(resolve, 200));
  await alive(server);
  assert.equal(server.child.exitCode, null);
  assert.equal(server.err, '');
  assert.equal(page.ws.readyState, 1);
  await startCall(page, phone.ws.readyState === 1 ? phone : await openPhone(server));
});

test('the log of a whole call holds no number, secret, SDP or candidate', async t => {
  const { server, page, phone } = await startPair(t);
  const { ticket } = await page.ask('login.ticket');
  for (const typed of ['WRONGCODE', ticket]) await login(server, typed);
  const number = '+8613912345678';
  const { callId, accepted, start } = await startCall(page, phone, { number, mode: 'sim' });
  page.send('rtc.offer', { callId, sdp: 'sdp-from-page' });
  phone.send('rtc.answer', { callId, sdp: 'sdp-from-phone' });
  page.send('rtc.ice', { callId, candidate: { candidate: 'candidate-of-page' } });
  phone.send('rtc.ice', { callId, candidate: { candidate: 'candidate-of-phone' } });
  for (const state of ['dialing', 'ringing', 'active']) phone.send('call.state', { callId, state });
  await until(() => page.got('call.state').length === 3, 'active');
  page.ws.terminate();
  const back = await openPage(server);
  back.send('call.resume', { callId });
  back.send('call.start', { number: '+86110', mode: 'sim' });
  back.send('call.start', { number: '*139*12345678#', mode: 'sim' });
  back.send('call.hangup', { callId });
  await phone.next('call.hangup');
  phone.send('call.state', { callId, state: 'ended', reason: number });
  await until(() => back.got('call.state').some(m => m.state === 'ended'), 'the end');
  phone.ws.close();
  await until(() => server.out.includes(`手机 ${ID} 断线`), 'the log');

  const log = server.out + server.err;
  assert.match(log, new RegExp(`${callId.slice(0, 8)} 开始，手机 ${ID}，号码 \\*{12}78\n`));
  assert.match(log, new RegExp(`${callId.slice(0, 8)} 结束，local_hangup\n`));
  for (const secret of [
    '3912345', '12345678', '+86110', 'sdp-from', 'candidate-of', 'WRONGCODE', ticket, ticket.replaceAll('-', ''), server.token, server.cookie.split('=')[1],
    server.sessionSecret, server.turnSecret, server.env.ACCESS_CODE_HASH, accepted.iceServers[0].credential, start.iceServers[0].credential,
  ]) {
    assert.ok(!log.includes(secret), `the log shows ${secret}`);
  }
});
