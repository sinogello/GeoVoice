import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientIp } from '../auth.js';
import { adminTicket, cookieIn, fakeEnv, getCookie, login, me, open, openPage, openPhone, ORIGIN, request, runNode, sleep, startServer } from './helpers.js';

const KEY = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/, COOKIE = /^__Host-cb=[\w-]{12}\.[\w-]{43}$/;
const FLAGS = ['HttpOnly', 'Max-Age=34560000', 'Path=/', 'SameSite=Strict', 'Secure']; // 400 days
const NONCE = 'one-page-all-along';
const statuses = async list => (await Promise.all(list)).map(res => res.status);
const answered = ({ status, body }) => [status, body && JSON.parse(body).reason];
const newTicket = async page => (await page.ask('login.ticket')).ticket;

test('a ticket gets a browser in, however it is typed', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  let ticket;
  do ticket = await newTicket(page); while (!ticket.includes('0') || !ticket.includes('1'));
  assert.match(ticket, KEY);
  const bare = ticket.replaceAll('-', '');
  for (const typed of [
    ticket, bare, ticket.toLowerCase(), ` ${bare.slice(0, 4)} ${bare.slice(4)}\n`, ticket.replaceAll('-', '—'), [...bare].join('-'), bare.replaceAll('0', 'O').replaceAll('1', 'I'),
    bare.replaceAll('0', 'o').replaceAll('1', 'l'), bare.replaceAll('1', 'L'), bare.replaceAll('1', 'i'),
  ]) {
    const res = await login(server, typed, { nonce: NONCE });
    assert.equal(res.status, 204, typed);
    const [cookie, ...flags] = res.headers['set-cookie'][0].split('; ');
    assert.match(cookie, COOKIE);
    assert.deepEqual(flags.sort(), FLAGS);
    const again = await me(server, `other=1; ${cookie}`);
    assert.equal(again.status, 204);
    assert.deepEqual([cookieIn(again), again.headers['set-cookie'][0].split('; ').slice(1).sort()], [cookie, FLAGS], 'its 400 days begin anew');
  }
});

test('ticket.js gives the admin a ticket, also before the server has ever run and while it runs', async t => {
  const { env } = fakeEnv();
  const run = runNode(t, 'ticket.js', { env: { STATE_DIRECTORY: env.STATE_DIRECTORY } });
  assert.equal(await run.exit, 0);
  assert.match(run.out.trimEnd(), KEY, 'and nothing else');
  const second = await adminTicket({ t, env });
  const server = await startServer(t, {}, env);
  assert.equal((await login(server, run.out)).status, 401, 'the second one has ended the first');
  server.cookie = await getCookie(server, second);
  const third = await adminTicket(server);
  const { user, users } = await (await openPage(server)).next('hello');
  assert.deepEqual([user.id, user.admin], [1, true]);
  assert.ok(Math.abs(users[0].ticketUntil - Date.now() - 3600_000) < 5000, 'good for an hour');
  assert.equal((await login(server, third)).status, 204);

  for (const STATE_DIRECTORY of [undefined, '/nonexistent']) {
    const nowhere = runNode(t, 'ticket.js', { env: { STATE_DIRECTORY } });
    assert.deepEqual([await nowhere.exit, nowhere.out], [1, '']);
    assert.ok(nowhere.err);
  }
});

test('a ticket gets one browser in, and only for a while', async t => {
  const server = await startServer(t, { loginTicket: 400 });
  const page = await openPage(server);
  const used = await newTicket(page);
  assert.equal((await login(server, used)).status, 204);
  assert.deepEqual(answered(await login(server, used)), [401, 'used']);
  const first = await newTicket(page), second = await newTicket(page);
  assert.equal((await login(server, first)).status, 401, 'a later one ends the one before');
  assert.equal((await login(server, second, { nonce: NONCE })).status, 204);
  const late = await newTicket(page);
  await sleep(450);
  assert.deepEqual(answered(await login(server, late)), [401, 'expired']);
  assert.equal((await login(server, second, { nonce: NONCE })).status, 401, 'nor does it get the same browser in again after that');
  for (const wrong of ['wrong', late.slice(0, -1), `${late}0`, late.replace(/.$/, last => (last === '0' ? '1' : '0'))]) assert.deepEqual(answered(await login(server, wrong, { ip: '192.0.2.2' })), [401, 'wrong'], wrong);
});

test('a page from before there were tickets calls it a code', async t => {
  const server = await startServer(t);
  const page = await openPage(server), ticket = await newTicket(page);
  const send = code => request(server, 'POST', '/api/login', { headers: { 'X-Forwarded-For': '192.0.2.1' }, body: JSON.stringify({ code }) });
  assert.deepEqual(answered(await send('ABCD-2345')), [401, 'wrong']);
  const res = await send(ticket.toLowerCase());
  assert.equal(res.status, 204);
  assert.equal((await me(server, cookieIn(res))).status, 204);
  assert.deepEqual(answered(await send(ticket)), [401, 'used']);
  assert.equal((await send(5)).status, 400);
});

test('two browsers with the same ticket at the same moment', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const ticket = await newTicket(page);
  const all = await Promise.all(Array.from({ length: 5 }, () => login(server, ticket)));
  assert.deepEqual(all.map(answered).sort(), [[204, ''], ...Array(4).fill([401, 'used'])]);
  assert.equal((await (await openPage(server)).next('hello')).logins.length, 2);
});

test('forged, altered and missing cookies are refused', async t => {
  const server = await startServer(t), other = await startServer(t);
  const [one, two] = [await getCookie(server), await getCookie(server)];
  const [id, secret] = one.split('=')[1].split('.');
  for (const cookie of [
    '', '__Host-cb=', `__Host-cb=${id}`, `__Host-cb=${id}.`, `__Host-cb=.${secret}`, `__Host-cb=${id}.${secret.slice(0, -1)}`, `__Host-cb=${id}.${secret}A`, `__Host-cb=${id}.${'A'.repeat(43)}`,
    `__Host-cb=${id.slice(1)}.${secret}`, `__Host-cb=${'A'.repeat(12)}.${secret}`, `__Host-cb=${id}.${two.split('.')[1]}`, `cb=${id}.${secret}`, `x__Host-cb=${id}.${secret}`, await getCookie(other),
  ]) {
    assert.equal((await me(server, cookie)).status, 401, cookie);
    assert.equal((await open(server, '/ws/client', { Cookie: cookie, Origin: ORIGIN })).status, 401, cookie);
  }
  assert.deepEqual(await statuses([me(server, one), me(server, two)]), [204, 204]);
});

test('an address is refused after five wrong tickets, and the right one gets in all the same', async t => {
  const server = await startServer(t);
  // At the same time, so that attempts still being checked count too.
  const burst = await Promise.all(Array.from({ length: 12 }, () => login(server, 'wrong', { ip: '192.0.2.10' })));
  assert.equal(burst.filter(res => res.status === 401).length, 5);
  const limited = burst.filter(res => res.status === 429);
  assert.equal(limited.length, 7);
  for (const res of limited) assert.ok(res.headers['retry-after'] > 590 && res.headers['retry-after'] <= 600);
  assert.equal((await login(server, undefined, { ip: '192.0.2.10' })).status, 204, 'nobody finds it by trying');
  assert.equal((await login(server, 'wrong', { ip: '192.0.2.10' })).status, 429);
  assert.equal((await login(server, 'wrong', { ip: '192.0.2.11' })).status, 401, 'other addresses are not affected');

  const fail = async (from, to) => {
    for (let n = from; n < to; n++) assert.deepEqual(await statuses(Array.from({ length: 5 }, () => login(server, 'wrong', { ip: `198.51.100.${n}` }))), Array(5).fill(401));
  };
  await fail(0, 198);
  for (const _ of [1, 2, 3, 4]) assert.equal((await login(server, 'wrong', { ip: '192.0.2.99' })).status, 401);
  const { status, headers } = await login(server, 'wrong', { ip: '192.0.2.99' });
  assert.equal(status, 429, 'a thousand');
  assert.ok(headers['retry-after'] > 3500 && headers['retry-after'] <= 3600);
  assert.equal((await login(server, undefined, { ip: '192.0.2.99' })).status, 204, 'strangers cannot keep anybody out');
  assert.equal(server.out.match(/登录失败/g).length, 1000, 'nor fill the log');
});

test('all addresses that one person has with IPv6 count as one', async t => {
  const server = await startServer(t);
  const wrong = ip => login(server, 'wrong', { ip }).then(({ status }) => status);
  for (const ip of ['2001:db8:5::1', '2001:db8:5:1::', '2001:DB8:0005:ffff:1:2:3:4', '2001:db8:5:0:0:0:0:9', '2001:db8:5::192.0.2.1']) assert.equal(await wrong(ip), 401, ip);
  assert.equal(await wrong('2001:db8:5:aaaa:bbbb::'), 429);
  for (const ip of ['2001:db8:6::1', '2001:db8::5:1', '::1', '::ffff:192.0.2.7', '192.0.2.7']) assert.equal(await wrong(ip), 401, ip);
  for (let n = 0; n < 3; n++) assert.equal(await wrong('192.0.2.7'), 401);
  assert.equal(await wrong('::ffff:192.0.2.7'), 429, 'the same address in another form');
  assert.match(server.out, /登录失败 2001:db8:5:1:: wrong/, 'the log has all of it');
});

test('right tickets and unusable requests are not failures', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const post = (body, headers) => request(server, 'POST', '/api/login', { headers: { 'X-Forwarded-For': '192.0.2.1', ...headers }, body });
  for (let n = 0; n < 8; n++) assert.equal((await login(server, await newTicket(page))).status, 204);
  const ticket = await newTicket(page);
  for (let n = 0; n < 8; n++) assert.equal((await login(server, ticket, { nonce: NONCE })).status, 204);
  const next = await newTicket(page), nonce = NONCE;
  for (const body of ['', '{', 'null', '[]', '{}', { nonce }, { ticket: 5, nonce }, { ticket: null, nonce }, ...[5, null, 'x'.repeat(15), 'x'.repeat(65)].map(nonce => ({ ticket: next, nonce }))]) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    assert.equal((await post(text)).status, 400, text);
  }
  assert.equal((await post(JSON.stringify({ ticket: 'x'.repeat(2000), nonce }))).status, 413);
  assert.equal((await post(JSON.stringify({ ticket: next, nonce }), { 'Transfer-Encoding': 'chunked' })).status, 204, 'no length given');
});

test('another site can neither log the owner out nor use up the attempts', async t => {
  const server = await startServer(t);
  const headers = { 'Sec-Fetch-Site': 'cross-site', 'X-Forwarded-For': '192.0.2.1' };
  for (let n = 0; n < 6; n++) assert.equal((await request(server, 'POST', '/api/login', { headers, body: '{"ticket":"x"}' })).status, 403);
  assert.equal((await request(server, 'POST', '/api/logout', { headers })).status, 403);
  assert.equal((await login(server)).status, 204);
});

test('logout clears the cookie', async t => {
  const server = await startServer(t);
  const res = await request(server, 'POST', '/api/logout', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(res.status, 204);
  assert.match(res.headers['set-cookie'][0], /^__Host-cb=; Max-Age=0; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
});

test('the page socket needs the cookie and the exact origin', async t => {
  const server = await startServer(t);
  const Cookie = await getCookie(server);
  const status = async headers => (await open(server, '/ws/client', headers)).status;
  assert.equal(await status({ Origin: ORIGIN }), 401);
  for (const Origin of ['https://evil.test', 'http://bridge.test', `${ORIGIN}:444`, `${ORIGIN}/`, 'null']) {
    assert.equal(await status({ Cookie, Origin }), 403, Origin);
  }
  assert.equal(await status({ Cookie }), 403, 'no origin');
  assert.equal(await status({ Origin: ORIGIN, Authorization: `Bearer ${server.token}` }), 401, 'the phone token is not a login');
  assert.deepEqual((await (await open(server, '/ws/client', { Cookie, Origin: ORIGIN })).next('hello')).phones, []);
});

test('the phone socket needs the phone token', async t => {
  const server = await startServer(t);
  const status = async Authorization =>
    (await open(server, '/ws/phone', { ...(Authorization && { Authorization }), 'X-Forwarded-For': '192.0.2.1' })).status;
  const Cookie = await getCookie(server);
  assert.equal((await open(server, '/ws/phone', { Cookie, Origin: ORIGIN })).status, 401, 'a login is not a phone');
  for (const value of [undefined, 'Bearer', 'Bearer ', `Basic ${server.token}`, server.token]) assert.equal(await status(value), 401, value);
  assert.deepEqual(await Promise.all(Array.from({ length: 31 }, () => status('Bearer wrong'))).then(all => all.sort()), [...Array(30).fill(401), 429]);
  const limited = await open(server, '/ws/phone', { Authorization: `Bearer ${server.token}`, 'X-Forwarded-For': '192.0.2.1' });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers['retry-after'] > 590);
  assert.equal((await openPhone(server)).ws.readyState, 1, 'the phone has another address');
});

test('X-Forwarded-For counts only when it comes from this machine', () => {
  const ip = (remoteAddress, forwarded) => clientIp({ socket: { remoteAddress }, headers: { 'x-forwarded-for': forwarded } });
  assert.equal(ip('127.0.0.1', '203.0.113.5'), '203.0.113.5');
  assert.equal(ip('::1', '203.0.113.5'), '203.0.113.5');
  assert.equal(ip('::ffff:127.0.0.1', 'made up, 203.0.113.5'), '203.0.113.5');
  assert.equal(ip('127.0.0.1'), '127.0.0.1');
  assert.equal(ip('198.51.100.7', '203.0.113.5'), '198.51.100.7');
  assert.equal(ip('::ffff:198.51.100.7', '127.0.0.1'), '198.51.100.7');
});
