// The key of a device: the cookie says who it is, and a signature proves it, on every connection.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Apple } from './apple.js';
import { addUser, as, cookieIn, flushed, getCookie, login, me, openPage, request, restart, signedCookie, sleep, startServer, until } from './helpers.js';

const newPair = (type = 'ec', options = { namedCurve: 'P-256' }) => generateKeyPairSync(type, options);
const publicOf = ({ publicKey }, format = 'der') => publicKey.export({ format, type: 'spki' });
const signed = ({ privateKey }, text) => sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
const proof = (pair, { challenge }, more) => ({ key: publicOf(pair).toString('base64'), signature: signed(pair, `geovoice login ${challenge}`), ...more });
const idOf = cookie => /=([\w-]{12})\./.exec(cookie)[1];
const rows = ({ env }, sql, ...args) => {
  const db = new DatabaseSync(path.join(env.STATE_DIRECTORY, 'sms.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
const kinds = page => page.got('logins').at(-1)?.logins.map(({ key }) => key);

// A device that has given its key to the server.
async function withKey(t, timers, more) {
  const server = await startServer(t, timers), pair = newPair(), page = await openPage(server);
  await page.next('hello');
  page.send('login.key', proof(pair, page, more));
  await until(() => kinds(page)?.[0], 'the key');
  return { server, pair, page };
}

// A page of this device that answers with this. Resolves to it once it is in, or to the code with which it was refused.
async function answered(server, pair, more) {
  const page = await openPage(server);
  page.send('login.key', proof(pair, page, more));
  return Promise.race([page.next('hello').then(() => page, () => 'nothing'), page.closed]);
}

test('a new device comes in and sends its key, and from then on nobody comes in without it', async t => {
  const server = await startServer(t), pair = newPair(), page = await openPage(server);
  assert.deepEqual((await page.next('hello')).logins.map(({ key }) => key), [null], 'the ticket was enough for the first time');
  assert.match(page.challenge, /^[\w-]{43}$/);
  page.send('login.key', proof(pair, page));
  await until(() => kinds(page)?.[0] === 'page', 'the key in the list');

  const next = await openPage(server);
  await sleep(100);
  assert.deepEqual(next.inbox, [], 'not a word before the proof');
  assert.notEqual(next.challenge, page.challenge);
  next.send('login.key', proof(pair, next));
  assert.equal((await next.next('hello')).login, idOf(server.cookie));

  assert.equal((await me(server)).status, 204, 'the cookie is good');
  assert.equal(await answered(server, newPair()), 4401, 'but no use to anybody else');
  assert.equal(page.ws.readyState, 1, 'who does not bother those who are in');
  await restart(server);
  assert.equal(await answered(server, newPair()), 4401, 'nor after a restart');
  assert.equal(typeof await answered(server, pair), 'object');
});

test('what is no proof', async t => {
  const { server, pair, page: first } = await withKey(t, { proof: 300 });
  const { privateKey } = newPair(), p384 = newPair('ec', { namedCurve: 'P-384' }), rsa = newPair('rsa', { modulusLength: 2048 }), ed = newPair('ed25519', {});
  const answers = {
    'nothing in it': () => ({}),
    'no signature': page => ({ key: proof(pair, page).key }),
    'the key of the device, signed with another': page => ({ ...proof(pair, page), signature: proof({ ...pair, privateKey }, page).signature }),
    'the challenge of another page': () => proof(pair, first),
    'the bare challenge': page => ({ ...proof(pair, page), signature: signed(pair, page.challenge) }),
    'not an answer to a challenge': page => ({ ...proof(pair, page), signature: signed(pair, 'geovoice login ') }),
    'a signature in DER': page => ({ ...proof(pair, page), signature: sign('sha256', Buffer.from(`geovoice login ${page.challenge}`), pair.privateKey).toString('base64') }),
    'another curve': page => proof(p384, page),
    RSA: page => ({ key: publicOf(rsa).toString('base64'), signature: sign('sha256', Buffer.from(`geovoice login ${page.challenge}`), rsa.privateKey).toString('base64') }),
    Ed25519: page => ({ key: publicOf(ed).toString('base64'), signature: sign(null, Buffer.from(`geovoice login ${page.challenge}`), ed.privateKey).toString('base64') }),
    numbers: () => ({ key: 5, signature: [1, 2] }),
    objects: () => ({ key: { key: 'x' }, signature: null }),
    'what looks like a very long list': page => ({ ...proof(pair, page), signature: { length: 2e9 } }),
    'a long text': () => ({ key: 'A'.repeat(50_000), signature: 'A' }),
    'the point at infinity': page => ({ ...proof(pair, page), key: Buffer.from('3019301306072a8648ce3d020106082a8648ce3d03010703020000', 'hex').toString('base64') }),
    'a point that is not on the curve': page => ({ ...proof(pair, page), key: Buffer.concat([publicOf(pair).subarray(0, 27), Buffer.alloc(64, 1)]).toString('base64') }),
    'more behind the key': page => ({ ...proof(pair, page), key: Buffer.concat([publicOf(pair), Buffer.alloc(1)]).toString('base64') }),
  };
  for (const [what, make] of Object.entries(answers)) {
    const page = await openPage(server);
    page.send('login.key', make(page));
    assert.equal(await page.closed, 4401, what);
    assert.deepEqual(page.inbox, [], what);
  }
  for (const [what, text] of Object.entries({ 'no JSON': '{', null: 'null', 'a text': '"login.key"', 'another message': JSON.stringify({ type: 'sms.threads' }), bytes: Buffer.from([0, 255]) })) {
    const page = await openPage(server);
    page.ws.send(text);
    assert.equal(await page.closed, 4401, what);
  }
  const silent = await openPage(server), start = performance.now();
  assert.equal(await silent.closed, 1006, 'no answer at all');
  assert.ok(performance.now() - start < 2000);
  const page = await openPage(server);
  page.send('login.key', proof(pair, page));
  await page.next('hello');
  page.send('login.key', proof(newPair(), page));
  await flushed(page);
  assert.equal(page.ws.readyState, 1, 'one that is in stays in');
  assert.equal(typeof await answered(server, pair), 'object', 'and the key is the same');
});

test('two pages of a new device at the same moment', async t => {
  const server = await startServer(t), pair = newPair();
  server.cookie = await getCookie(server);
  const pages = await Promise.all([openPage(server), openPage(server)]);
  for (const page of pages) page.send('login.key', proof(pair, page));
  await Promise.race(pages.map(page => page.closed));
  const left = pages.filter(page => page.ws.readyState === 1);
  assert.equal(left.length, 1, 'one of them has to come again');
  await until(() => kinds(left[0])?.[0] === 'page', 'the key in the list');
  assert.equal(typeof await answered(server, pair), 'object', 'and gets in with the same key');
  assert.equal(left[0].ws.readyState, 1);
});

test('somebody who is in with the cookie alone is out once the device has a key', async t => {
  const server = await startServer(t), pair = newPair();
  server.cookie = await getCookie(server);
  const thief = await openPage(server), page = await openPage(server);
  await thief.next('hello');
  await page.next('hello');
  page.send('login.key', proof(pair, page));
  assert.equal(await thief.closed, 1006);
  assert.equal(await answered(server, newPair()), 4401);
  assert.equal(page.ws.readyState, 1);
});

test('a page from before there were keys goes on as long as its device has not sent one', async t => {
  const server = await startServer(t);
  server.cookie = signedCookie(server);
  for (let n = 0; n < 2; n++) {
    const page = await openPage(server);
    assert.deepEqual((await page.next('hello')).logins.map(({ key }) => key), [null]);
  }
  server.cookie = cookieIn(await me(server));
  const page = await openPage(server), pair = newPair();
  await page.next('hello');
  page.send('login.key', proof(pair, page));
  await until(() => kinds(page)?.[0], 'the key');
  server.cookie = signedCookie(server);
  assert.equal(typeof (await openPage(server)).next, 'function', 'another cookie from then is another device');
});

test('later it is told to load anew, and nothing else', async t => {
  const { server, pair } = await withKey(t, { outdated: 100 }), page = await openPage(server), old = await openPage(server);
  page.send('login.key', proof(pair, page));
  const { build } = await page.next('hello');
  assert.deepEqual(await old.next('hello'), { type: 'hello', old: true, build, phones: [], call: null });
  old.send('sms.threads');
  assert.equal(await old.closed, 4401);
  assert.deepEqual(old.inbox, []);
});

for (const how of ['Safari has deleted the key', 'the app keeps it in the chip']) test(`${how}, and the page has been left alone for a while`, async t => {
  const apple = await Apple.start(t), chip = how.includes('chip');
  const server = await startServer(t, { untouched: 600 }, apple.env), pair = newPair(), page = await openPage(server);
  await page.next('hello');
  page.send('bark.set', { token: 'cafe'.repeat(16), loud: false });
  page.send('login.key', proof(pair, page, { chip }));
  await until(() => kinds(page)?.[0] === (chip ? 'chip' : 'page'), 'the key in the list');
  page.send('login.touched');
  await flushed(page);
  const another = newPair();
  assert.equal(await answered(server, another), 4401, 'somebody has just been here with the right one');
  await sleep(700);
  page.send('login.touched');
  await flushed(page);
  assert.equal(await answered(server, another), 4401, 'and again');
  await sleep(700);
  if (chip) {
    assert.equal(await answered(server, another), 4401, 'that one cannot get lost');
    return assert.equal(typeof await answered(server, pair, { chip }), 'object');
  }
  assert.equal(typeof await answered(server, another), 'object', 'the cookie does once');
  assert.equal(await page.closed, 1006, 'who is in with the key before has to come again');
  const news = () => apple.got.filter(({ payload }) => payload.aps.alert.title === '登录着的设备换了密钥').length;
  await until(news, 'the notification');
  for (const one of [pair, another, pair, another]) assert.equal(typeof await answered(server, one), 'object', 'nobody knows who is the right one');
  await sleep(200);
  assert.equal(news(), 3, 'but the iPhone does not ring all night');
  const last = await answered(server, another);
  assert.equal(typeof last, 'object');
  last.send('login.touched');
  await flushed(last);
  assert.equal(await answered(server, pair), 4401, 'the old key is over');
});

test('a login that ends while it proves itself', async t => {
  const { server, pair, page } = await withKey(t), id = idOf(server.cookie);
  const other = as(server, await getCookie(server, (await page.ask('login.ticket')).ticket)), second = await openPage(other);
  await second.next('hello');
  const waiting = await openPage(server);
  second.send('login.end', { id });
  await flushed(second);
  waiting.send('login.key', proof(pair, waiting));
  assert.equal(await waiting.closed, 4401);
  assert.deepEqual(waiting.inbox, []);
  assert.deepEqual(rows(server, 'SELECT secret, key FROM login WHERE id = ?', id).map(row => ({ ...row })), [{ secret: null, key: null }]);
  assert.equal((await me(server)).status, 401);
});

test('a browser that has lost its key logs in anew, and is in the list once', async t => {
  const { server, page } = await withKey(t);
  const other = as(server, await getCookie(server, (await page.ask('login.ticket')).ticket)), second = await openPage(other);
  await second.next('hello');
  const { ticket } = await second.ask('login.ticket'), nonce = 'one-page-all-along';
  const again = () => request(server, 'POST', '/api/login', { headers: { Cookie: server.cookie }, body: JSON.stringify({ ticket, nonce }) });
  const fresh = cookieIn(await again());
  assert.equal(fresh, cookieIn(await again()), 'the answer can have got lost');
  await until(() => page.ws.readyState > 1, 'the pages of the old login to end');
  await until(() => second.got('logins').at(-1)?.logins.map(one => one.id).join() === [idOf(other.cookie), idOf(fresh)].join(), 'the list without the old one');
  assert.equal((await me(server, fresh)).status, 204);
  assert.equal((await me(server)).status, 401);
});

test('the key of one user is of no use to another', async t => {
  const { server, page, pair } = await withKey(t), user = await addUser(server, page), own = newPair(), theirs = await openPage(user);
  await theirs.next('hello');
  theirs.send('login.key', proof(own, theirs));
  await until(() => kinds(theirs)?.[0], 'their key');
  assert.equal(await answered(user, pair), 4401);
  assert.equal(await answered(server, own), 4401);
  const list = rows(server, 'SELECT user, key FROM login WHERE key IS NOT NULL ORDER BY user');
  assert.deepEqual(list.map(({ key }) => Buffer.from(key).toString('hex')), [pair, own].map(one => publicOf(one).toString('hex')), 'only the public keys are here');
  assert.equal((await login(server, 'AAAA-AAAA-AAAA')).status, 401);
});
