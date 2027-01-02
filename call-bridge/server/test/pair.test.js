import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { App, CN, HK, incoming, openApp, sendSms, status } from './app.js';
import { openPage, request, sleep, startServer, until } from './helpers.js';

const newCode = async page => (await page.ask('device.code')).code;
const wrong = code => String((Number(code) + 1) % 1e8).padStart(8, '0');
const from = ip => ({ 'X-Forwarded-For': ip });

test('pairing, and what the page shows of a phone', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  assert.deepEqual((await page.next('hello')).devices, []);
  const app = new App(server, { lines: [CN, HK], problems: ['battery', 'Not a word', 5, null] });
  const { code, seconds } = await page.ask('device.code');
  assert.match(code, /^\d{8}$/);
  assert.equal(seconds, 600);
  assert.equal((await app.pair(code)).status, 200);
  const { devices: [device], paired } = await page.next('devices');
  assert.equal(paired, device.id);
  assert.deepEqual({ ...device, id: null, seenAt: null, lines: device.lines.map(line => ({ ...line, id: null })) },
    { id: null, seenAt: null, paired: true, model: 'Fake 1', version: '2.0', canSend: true, problems: ['battery'], online: true, telegram: null, telegramWaits: false, share: null,
      lines: [CN, HK].map(line => ({ id: null, ...line, active: true })) });
  await app.sync();
  await app.sync();
  await sleep(100);
  assert.equal(page.got('devices').length, 0, 'nothing new, so nothing is said');

  app.phone.lines = [HK]; // the SIM was taken out
  await app.sync();
  assert.deepEqual((await page.next('devices')).devices[0].lines.map(({ sub, active }) => [sub, active]), [[2, false], [5, true]]);
  app.phone.lines = null; // the permission was taken away
  app.phone.problems = ['no_phone'];
  await app.sync();
  const { devices: [later] } = await page.next('devices');
  assert.deepEqual([later.problems, later.lines.map(line => line.active)], [['no_phone'], [false, true]]);
});

test('a code is good for one phone, also when its answer gets lost', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const code = await newCode(page);
  assert.equal(await newCode(page), code, 'opening the screen again does not end the code that is being typed in');
  const app = new App(server), other = new App(server);
  assert.equal((await app.pair(code)).status, 200);
  const lost = app.token;
  assert.equal((await app.pair(code)).status, 200);
  assert.equal((await app.sync({ token: lost })).status, 401);
  assert.equal((await app.sync()).status, 200);
  assert.equal((await other.pair(code)).status, 403);
  const next = await newCode(page);
  assert.notEqual(next, code);
  assert.equal((await other.pair(code)).status, 403, 'a new code ends the old one');
  assert.equal((await other.pair(next)).status, 200);
});

test('a code expires, and is not there before anybody asked for one', async t => {
  const server = await startServer(t, { code: 1000 });
  const app = new App(server);
  for (const code of ['', '00000000', undefined, null, {}, []]) assert.equal((await app.pair(code)).status, 403);
  for (let n = 0; n < 5; n++) assert.equal((await app.pair('12345678')).status, 403, 'and nobody is locked out by that');
  const page = await openPage(server);
  const code = await newCode(page);
  await sleep(850);
  const next = await newCode(page);
  assert.notEqual(next, code, 'one with hardly any time left is not shown again');
  await sleep(1050);
  assert.equal((await app.pair(next)).status, 403);
});

test('guessing the code', async t => {
  const server = await startServer(t, {}, { LIMITS: '{"guesses":6}' });
  const page = await openPage(server);
  const code = await newCode(page);
  const stranger = new App(server), app = new App(server);
  for (let n = 0; n < 5; n++) assert.equal((await stranger.pair(wrong(code), from('203.0.113.1'))).status, 403);
  const refused = await stranger.pair(code, from('203.0.113.1'));
  assert.equal(refused.status, 429);
  assert.ok(refused.headers['retry-after'] > 500);
  assert.equal((await app.pair(code, from('203.0.113.2'))).status, 200, 'the owner is not locked out');
  assert.equal((await stranger.pair(wrong(code), from('203.0.113.3'))).status, 403);
  assert.equal((await app.pair(code, from('203.0.113.2'))).status, 403, 'too many in all end the code');
  assert.notEqual(await newCode(page), code);
  for (const phoneId of ['', 'short', 5, null, 'x'.repeat(64), 'A'.repeat(64), 'a'.repeat(65)]) {
    const body = JSON.stringify({ code, phoneId });
    assert.equal((await request(server, 'POST', '/device/pair', { headers: from('203.0.113.4'), body })).status, 400);
  }
});

test('guesses at the same time count as well', async t => {
  const server = await startServer(t);
  const page = await openPage(server), code = await newCode(page), body = JSON.stringify({ code: wrong(code), phoneId: 'a'.repeat(64) });
  const guess = () => {
    const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/device/pair', agent: false, headers: { ...from('203.0.113.1'), 'Content-Length': body.length } });
    const answer = once(req, 'response').then(([res]) => res.resume().statusCode);
    req.flushHeaders();
    return { req, answer };
  };
  const guesses = Array.from({ length: 60 }, guess);
  await sleep(300); // all of them are here before the first one says its code
  for (const { req } of guesses) req.end(body);
  const answers = await Promise.all(guesses.map(({ answer }) => answer));
  assert.deepEqual([403, 429].map(code => answers.filter(one => one === code).length), [5, 55]);
});

test('all addresses that one person has with IPv6 count as one', async t => {
  const server = await startServer(t), page = await openPage(server), app = new App(server), code = wrong(await newCode(page));
  const guess = async ip => (await app.pair(code, from(ip))).status;
  for (let n = 1; n <= 5; n++) assert.equal(await guess(`2001:db8:1:${n}::1`), 403);
  assert.deepEqual([await guess('2001:db8:1:6::1'), await guess('2001:db8:2::1')], [429, 403]);
});

test('a phone that is paired again never gets what it may have sent already', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const handed = await sendSms(page, app, { text: '1' });
  const accepted = await sendSms(page, app, { text: '2' });
  assert.equal((await app.sync()).send.length, 2);
  await app.sync({ events: [status(accepted, 'accepted')] });
  // The app is installed anew: it has forgotten its token and what it has sent.
  const again = new App(server, { phoneId: app.phoneId });
  assert.equal((await again.pair(await newCode(page))).status, 200);
  assert.equal((await app.sync()).status, 401, 'the old token is dead');
  for (const id of [handed, accepted]) assert.equal((await page.sms(id, 'unknown')).error, 'paired_again');
  assert.deepEqual((await again.sync()).send, []);
  const { devices } = await (await openPage(server)).next('hello');
  assert.equal(devices.length, 1, 'it is still the same phone');
  const id = await sendSms(page, app);
  assert.deepEqual((await again.sync()).send.map(sms => sms.id), [id], 'and still the same line');
  // The app had only been paired again, and still had a report.
  await again.sync({ events: [status(accepted, 'sent')] });
  await page.sms(accepted, 'sent');
});

test('the request of the old token is answered without a 401 when the phone is paired again', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const poll = app.sync({ wait: 60 });
  await sleep(50);
  await app.pair(await newCode(page));
  assert.deepEqual(await poll.then(({ status: code, send }) => [code, send]), [200, []], 'the app would give up its new token');
});

test('what the phone never got goes out after pairing it again', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  const again = new App(server, { phoneId: app.phoneId });
  await again.pair(await newCode(page));
  assert.deepEqual((await again.sync()).send.map(sms => sms.id), [id]);
});

test('removing a phone', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const event = incoming();
  await app.sync({ events: [event] });
  const handed = await sendSms(page, app, { text: '1' });
  await app.sync();
  await app.sync({ events: [status(handed, 'accepted')] });
  const poll = app.sync({ wait: 60 });
  await sleep(50);
  page.send('device.remove', { id: app.device.id });
  assert.equal((await poll).status, 401);
  assert.equal((await app.sync()).status, 401);
  assert.deepEqual([(await page.sms(handed, 'unknown')).error], ['removed']);
  page.send('sms.send', { id: randomUUID(), line: app.line, to: '10086', text: 'x', age: 0 });
  assert.equal((await page.next('sms.rejected')).reason, 'no_line');
  const fresh = await openPage(server);
  const { devices: [device] } = await fresh.next('hello');
  assert.deepEqual([device.paired, device.online, device.canSend], [false, false, false]);
  const { messages: [sms] } = await fresh.ask('sms.messages', { thread: '95588' });
  assert.ok(device.lines.some(line => line.id === sms.line), 'and its messages can still be explained');

  const back = new App(server, { phoneId: app.phoneId });
  assert.equal((await back.pair(await newCode(page))).status, 200);
  assert.deepEqual((await back.sync()).send, []);
  page.send('device.remove', { id: 'nobody' });
  await sleep(50);
  assert.equal(server.err, '');
});

test('a phone that is removed while its upload is on the way', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const id = await sendSms(page, app);
  const body = JSON.stringify({ wait: 0, phone: app.phone, events: [incoming()] });
  const headers = { Authorization: `Bearer ${app.token}`, 'Content-Length': Buffer.byteLength(body) };
  const answer = Promise.withResolvers();
  const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/device/sync', agent: false, headers }, answer.resolve);
  req.write(body.slice(0, 40));
  await sleep(50);
  page.send('device.remove', { id: app.device.id });
  assert.equal((await page.sms(id, 'failed')).error, 'removed', 'it never got this one');
  req.end(body.slice(40));
  assert.equal((await answer.promise).statusCode, 401);
  assert.equal((await (await openPage(server)).next('hello')).unread, 0, 'nothing of it was stored, and nothing was confirmed');
});

test('two phones at the same time', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const other = new App(server, { model: 'Fake 2', lines: [HK] });
  await other.pair(await newCode(page));
  const { devices } = await page.next('devices');
  const [first, second] = [app.sync({ wait: 60 }), other.sync({ wait: 60 })];
  await sleep(50);
  const id = await sendSms(page, { line: devices[1].lines[0].id }, { to: '+8613800138000' });
  assert.deepEqual((await second).send.map(sms => [sms.id, sms.sub]), [[id, 5]]);
  await until(() => page.got('sms').length, 'told');
  first.gone();
});
