// What is logged in: the answer that got lost, the cookies from before there were tickets, the list of all logins, and how they end.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { as, cookieIn, flushed, getCookie, login, me, open, openPage, ORIGIN, request, restart, signedCookie, sleep, startCall, startPair, startServer, until } from './helpers.js';

const NONCE = 'one-page-all-along', DAY = 24 * 3600;
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const near = (value, wanted = Date.now()) => assert.ok(Math.abs(value - wanted) < 5000, `${value} is not about ${wanted}`);
const idOf = cookie => /^__Host-cb=([\w-]{12})\.[\w-]{43}$/.exec(cookie)[1];
const newTicket = async page => (await page.ask('login.ticket')).ticket;
const logout = (server, Cookie) => request(server, 'POST', '/api/logout', { headers: { Cookie } });

// Neither a page nor its socket gets in with any of these.
async function refused(server, ...cookies) {
  for (const Cookie of cookies) {
    assert.equal((await me(server, Cookie)).status, 401, Cookie);
    assert.equal((await open(server, '/ws/client', { Cookie, Origin: ORIGIN })).status, 401, Cookie);
  }
}

// Resolves once the last list this page was told is this one, { id: online }.
const told = (page, wanted) => until(() => {
  const last = page.got('logins').at(-1)?.logins.map(({ id, online }) => [id, online]);
  return last && isDeepStrictEqual(Object.fromEntries(last), wanted);
}, `the list ${JSON.stringify(wanted)}`);

// Two devices of the admin with a page each.
async function openTwo(t, timers) {
  const server = await startServer(t, timers);
  const page = await openPage(server);
  const other = as(server, await getCookie(server, await newTicket(page)));
  const second = await openPage(other);
  return { server, page, other, second, ids: [server, other].map(({ cookie }) => idOf(cookie)) };
}

test('a page that has not heard the answer gets the same cookie again, and nobody else does', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const ticket = await newTicket(page);
  const cookies = await Promise.all(Array.from({ length: 5 }, () => getCookie(server, ticket, { nonce: NONCE })));
  const [cookie] = cookies;
  assert.deepEqual(cookies, Array(5).fill(cookie));
  assert.equal((await me(server, cookie)).status, 204);
  assert.equal((await login(server, ticket, { nonce: `${NONCE}-` })).status, 401);

  const next = await newTicket(page), another = await getCookie(server, next, { nonce: NONCE });
  assert.notEqual(idOf(another), idOf(cookie), 'another ticket is another login');
  assert.equal((await login(server, ticket, { nonce: NONCE })).status, 401, 'which ends the ticket before');
  assert.equal((await me(server, cookie)).status, 204, 'but not what has logged in with it');

  page.send('login.end', { id: idOf(another) });
  await flushed(page);
  assert.equal((await login(server, next, { nonce: NONCE })).status, 401, 'one that was ended does not come back');
  await refused(server, another);
  await restart(server);
  assert.equal((await login(server, next, { nonce: NONCE })).status, 401);
  await refused(server, another);
});

test('every page of the user sees all logins, and which of them have a page open', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const { login: own, logins: [first, ...none] } = await page.next('hello');
  assert.deepEqual([first.id, first.online, none], [own, true, []]);
  assert.equal(own, idOf(server.cookie));

  const { ticket, seconds } = await page.ask('login.ticket');
  assert.equal(seconds, 600);
  const other = as(server, await getCookie(server, ticket, { agent: SAFARI })), id = idOf(other.cookie);
  await told(page, { [own]: true, [id]: false });
  const { madeAt, seenAt, ...rest } = page.got('logins').at(-1).logins.find(one => one.id === id);
  assert.deepEqual(rest, { id, name: 'iPhone · Safari', online: false, key: null });
  near(madeAt);
  near(seenAt);

  const second = await openPage(other);
  await told(page, { [own]: true, [id]: true });
  const hello = await second.next('hello');
  assert.deepEqual([hello.login, hello.logins.map(one => [one.id, one.online]).sort()], [id, [[own, true], [id, true]].sort()]);
  const third = await openPage(other);
  second.ws.close();
  await second.closed;
  await flushed(page);
  assert.equal(page.got('logins').at(-1).logins.find(one => one.id === id).online, true, 'it has another one');
  third.ws.terminate();
  await told(page, { [own]: true, [id]: false });

  await sleep(50);
  await me(other);
  const { logins } = await (await openPage(server)).next('hello');
  const later = logins.find(one => one.id === id);
  assert.ok(later.seenAt >= madeAt + 50, 'when it was last used');
  assert.equal(later.madeAt, madeAt);
});

test('the name of a login says what it is', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const [mac, windows] = ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'];
  const names = {
    'iPhone · Safari': SAFARI, 'Mac · GeoVoice': `${mac}605.1.15 (KHTML, like Gecko) GeoVoice/1.1`, 'Mac · Safari': `${mac}605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15`,
    'Mac · Chrome': `${mac}537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36`, 'Windows · Chrome': windows, 'Windows · Edge': `${windows} Edg/143.0.0.0`, '': 'what is this',
  };
  for (const [name, agent] of Object.entries(names)) {
    const id = idOf(await getCookie(server, await newTicket(page), { agent }));
    assert.equal((await until(() => page.got('logins').at(-1)?.logins.find(one => one.id === id), 'the login')).name, name);
  }
});

test('a login is ended from another device, and from its own', async t => {
  const { server, page, other, second, ids: [own, id] } = await openTwo(t);
  const third = await openPage(other);
  await told(page, { [own]: true, [id]: true });
  page.inbox = [];
  for (const wrong of ['nobodynobody', '', 5, null, undefined, [id], own.slice(1)]) page.send('login.end', { id: wrong });
  await flushed(page);
  assert.deepEqual([page.inbox, second.ws.readyState], [[], 1]);

  const asked = performance.now();
  page.send('login.end', { id });
  await Promise.all([second.closed, third.closed]);
  assert.ok(performance.now() - asked < 2000, 'at once');
  await told(page, { [own]: true });
  await refused(server, other.cookie);
  assert.equal(page.ws.readyState, 1);

  page.send('login.end', { id: own });
  await page.closed;
  await refused(server, server.cookie);
  await restart(server);
  await refused(server, server.cookie, other.cookie);
});

test('logging out ends the login on the server as well', async t => {
  const { server, page, other, second, ids: [own, id] } = await openTwo(t);
  await told(page, { [own]: true, [id]: true });
  const { status, headers } = await logout(server, other.cookie);
  assert.deepEqual([status, headers['set-cookie']], [204, ['__Host-cb=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict']]);
  await second.closed;
  await told(page, { [own]: true });
  await refused(server, other.cookie);
  for (const cookie of ['', other.cookie, `__Host-cb=${own}.${'A'.repeat(43)}`]) assert.equal((await logout(server, cookie)).status, 204);
  await flushed(page);
  assert.equal((await me(server)).status, 204, 'nobody logs somebody else out');
});

for (const how of ['ended', 'logged out']) test(`the tickets that were made on a device which is ${how}`, async t => {
  const { server, page, other, second, ids: [, id] } = await openTwo(t);
  const statuses = async (...tickets) => (await Promise.all(tickets.map(ticket => login(server, ticket)))).map(res => res.status);
  second.send('user.add', { name: '小明' });
  const { ticket: theirs } = await second.next('user.ticket');
  second.send('user.add', { name: '小红' });
  page.send('user.ticket', { id: (await second.next('user.ticket')).id });
  const { ticket: fromHere } = await page.next('user.ticket');
  const inBefore = await getCookie(server, await newTicket(second)), own = await newTicket(second);
  await restart(server);
  const [here, there] = [await openPage(server), await openPage(other)];
  if (how === 'ended') here.send('login.end', { id });
  else await logout(server, other.cookie);
  await there.closed;
  await flushed(here);
  if (how === 'ended') assert.deepEqual(here.got('users').at(-1).users.map(({ ticketUntil }) => ticketUntil !== null), [false, false, true]);
  assert.deepEqual(await statuses(own, theirs, fromHere), how === 'ended' ? [401, 401, 204] : [204, 204, 204]);
  assert.equal((await me(server, inBefore)).status, 204, 'whoever is in stays in');
});

test('a login that has a call takes it with it, and no other', async t => {
  const { server, page, phone } = await startPair(t);
  const other = as(server, await getCookie(server, await newTicket(page))), third = as(server, await getCookie(server, await newTicket(page)));
  const second = await openPage(other);
  await openPage(third);
  const { callId } = await startCall(second, phone);
  phone.send('call.state', { callId, state: 'active' });
  assert.equal((await page.next('call.state')).state, 'active');
  page.send('login.end', { id: idOf(third.cookie) });
  await flushed(page);
  await flushed(phone);
  assert.deepEqual(phone.inbox, []);

  page.send('login.end', { id: idOf(other.cookie) });
  assert.deepEqual(await phone.next('call.hangup'), { type: 'call.hangup', callId, reason: 'client_lost' }, 'without waiting for it to come back');
  await second.closed;
  phone.send('call.state', { callId, state: 'ended', reason: 'client_lost' });
  assert.equal((await page.next('call.state')).reason, 'client_lost');
  await startCall(page, phone);
});

test('a server that is started again knows the logins and the ticket', async t => {
  const { server, page, other } = await openTwo(t);
  const ticket = await newTicket(page);
  await restart(server, 'SIGKILL');
  for (const { cookie } of [server, other]) assert.equal((await me(server, cookie)).status, 204);
  const { logins } = await (await openPage(server)).next('hello');
  assert.deepEqual(logins.map(({ id, online }) => [id, online]).sort(), [[idOf(server.cookie), true], [idOf(other.cookie), false]].sort());
  assert.equal((await login(server, ticket)).status, 204);
});

// ---- a cookie that was signed, from before there were tickets

test('a signed cookie is one login, however often it is used at the same time', async t => {
  const server = await startServer(t);
  const old = signedCookie(server), another = signedCookie(server, 29 * DAY);
  const [pages, answers] = await Promise.all([
    Promise.all(Array.from({ length: 4 }, () => openPage(as(server, old)))),
    Promise.all(Array.from({ length: 8 }, () => me(server, old))),
  ]);
  const cookies = new Set(answers.map(cookieIn)), [id, ...none] = new Set([...cookies].map(idOf));
  assert.deepEqual(none, []);
  for (const cookie of cookies) assert.equal((await me(server, cookie)).status, 204, 'whichever of them the browser has kept');
  assert.match(answers[0].headers['set-cookie'][0], /; Max-Age=34560000; /);
  for (const page of pages) {
    const { user, login: own, logins } = await page.next('hello');
    assert.deepEqual([user.id, user.admin, own, logins.map(one => one.id)], [1, true, id, [id]]);
  }
  await restart(server);
  assert.equal(idOf(cookieIn(await me(server, old))), id, 'and later');
  assert.notEqual(idOf(cookieIn(await me(server, another))), id, 'another one is another device');
  assert.equal((await (await openPage(as(server, old))).next('hello')).logins.length, 2);
});

for (const how of ['ended', 'logged out']) test(`a login of a signed cookie that has been ${how} is over for that cookie as well`, async t => {
  const server = await startServer(t);
  const old = signedCookie(server);
  const page = await openPage(server), pages = [await openPage(as(server, old))];
  const cookie = cookieIn(await me(server, old));
  pages.push(await openPage(as(server, cookie)));
  if (how === 'ended') page.send('login.end', { id: idOf(cookie) });
  else await logout(server, old);
  await Promise.all(pages.map(({ closed }) => closed));
  await refused(server, old, cookie);
  await told(page, { [idOf(server.cookie)]: true });
  await restart(server);
  await refused(server, old, cookie);
});

test('logging out with a signed cookie that the server has not seen yet', async t => {
  const server = await startServer(t);
  const old = signedCookie(server);
  assert.equal((await logout(server, old)).status, 204);
  await refused(server, old);
  assert.equal((await (await openPage(server)).next('hello')).logins.length, 1);
});

test('all devices that have not been here since there were tickets are ended at once', async t => {
  const server = await startServer(t);
  const [known, unknown] = [signedCookie(server), signedCookie(server, 20 * DAY)];
  const pages = [await openPage(server), await openPage(server)], [page] = pages;
  assert.equal((await page.next('hello')).older, true);
  const cookie = cookieIn(await me(server, known));
  for (const one of pages) await until(() => one.got('logins').at(-1)?.logins.length === 2 && one.got('logins').at(-1).older, 'the list');
  page.send('login.end', { id: 'older' });
  for (const one of pages) await until(() => one.got('logins').at(-1).older === false, 'the list without them');
  assert.equal(page.got('logins').at(-1).logins.length, 2);
  await refused(server, unknown);
  await restart(server);
  await refused(server, unknown);
  assert.deepEqual([(await me(server, known)).status, (await me(server, cookie)).status, (await me(server)).status], [204, 204, 204], 'those that have been here are in the list');
  assert.equal((await (await openPage(server)).next('hello')).older, false);
});

test('after 30 days there are none of them left', async t => {
  const server = await startServer(t);
  const older = async () => (await (await openPage(server)).next('hello')).older;
  for (const [days, left] of [[29, true], [2, false]]) {
    const db = new DatabaseSync(path.join(server.env.STATE_DIRECTORY, 'sms.db'));
    db.exec(`UPDATE user SET made_at = made_at - ${days * DAY * 1000}`);
    db.close();
    assert.equal(await older(), left);
  }
});

test('a signed cookie that is over, altered or signed by somebody else is refused', async t => {
  const server = await startServer(t);
  const short = signedCookie(server, 2), cookie = cookieIn(await me(server, short));
  const [expiry, mac] = signedCookie(server).split('=')[1].split('.');
  await refused(server, signedCookie(server, -1), signedCookie(server, 30 * DAY, 'another ticket'), `__Host-cb=${Number(expiry) + 1}.${mac}`, `__Host-cb=${expiry}.${mac.slice(0, -1)}`, `cb=${expiry}.${mac}`);
  await sleep(2100);
  await refused(server, short);
  assert.equal((await me(server, cookie)).status, 204, 'what it has become lasts longer');
  assert.equal((await (await openPage(server)).next('hello')).logins.length, 2, 'the others have left nothing behind');
});

test('without what they were signed with, no signed cookie is good', async t => {
  for (const missing of [['SESSION_SECRET'], ['ACCESS_CODE_HASH'], ['SESSION_SECRET', 'ACCESS_CODE_HASH']]) for (const nothing of [undefined, '']) {
    const server = await startServer(t, {}, Object.fromEntries(missing.map(name => [name, nothing])));
    const { SESSION_SECRET: secret = '', ACCESS_CODE_HASH: hash = '' } = server.env;
    const keys = [secret + hash, `${secret || undefined}${hash || undefined}`, `${secret || null}${hash || null}`, server.sessionSecret, 'undefined', 'NaN'];
    await refused(server, ...keys.map(key => signedCookie(server, 30 * DAY, key)));
    assert.equal((await (await openPage(server)).next('hello')).older, false);
  }
});
