import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { Limiter } from '../limiter.js';
import { fakeEnv, flushed, getCookie, openPage, openPhone, request, runNode, sleep, startCall, startPair, startServer, until } from './helpers.js';

test('the server refuses to start without a complete, sound configuration', async t => {
  const { env, ...secrets } = fakeEnv();
  const broken = [
    ...['PUBLIC_ORIGIN', 'PHONE_TOKEN_HASH', 'TURN_SECRET', 'TURN_HOST', 'STATE_DIRECTORY'].map(name => [name, undefined]),
    ['TURN_SECRET', ''], ['PUBLIC_ORIGIN', 'bridge.test'], ['PUBLIC_ORIGIN', 'ftp://bridge.test'], ['PHONE_TOKEN_HASH', secrets.token],
    ['PHONE_TOKEN_HASH', 'scrypt$AAAA$AAAA'], ['TIMERS', '{"ping":0}'], ['TIMERS', '{"pong":5}'], ['LIMITS', '{"smsHour":0}'], ['BARK_KEY', 'AAAA'],
  ];
  await Promise.all(broken.map(async ([name, value]) => {
    const run = runNode(t, 'server.js', { env: { ...env, [name]: value } });
    const code = await Promise.race([run.exit, until(() => run.out && 'started', 'an exit')]);
    assert.equal(code, 1, `${name}=${value}`);
    assert.match(run.err, new RegExp(`^不能启动：.*${name}`));
    for (const secret of Object.values(secrets)) assert.ok(!run.err.includes(secret));
  }));
  const run = runNode(t, 'server.js', { env: { ...env, PUBLIC_DIR: import.meta.dirname } });
  assert.equal(await run.exit, 1);
  assert.match(run.err, /index\.html/);
});

test('hash.js prints a hash that the server accepts', async t => {
  const hash = async input => {
    const run = runNode(t, 'hash.js', { input });
    return { code: await run.exit, ...run };
  };
  const token = await hash('Phone-Token_1\n');
  assert.match(token.out, /^scrypt\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+\n$/);
  const [, salt, digest] = token.out.trim().split('$');
  assert.equal(scryptSync('Phone-Token_1', Buffer.from(salt, 'base64'), 32).toString('base64'), digest);
  assert.notEqual((await hash('Phone-Token_1')).out, token.out, 'a new salt each time');
  assert.equal(token.err, '');

  const server = Object.assign(await startServer(t, {}, { PHONE_TOKEN_HASH: token.out.trim() }), { token: 'Phone-Token_1' });
  const phone = await openPhone(server);
  await flushed(phone);
  const nothing = await hash(' \n');
  assert.deepEqual([nothing.code, nothing.out], [1, '']);
});

test('ticket.js --first prints a ticket only if nobody can have been logged in yet', async t => {
  const server = await startServer(t);
  const first = async () => {
    const run = runNode(t, 'ticket.js', { env: server.env, args: ['--first'] });
    assert.equal(await run.exit, 0, run.err);
    return run.out.trim();
  };
  await first();
  server.cookie = await getCookie(server, await first());
  assert.equal(await first(), '');
  await request(server, 'POST', '/api/logout', { headers: { Cookie: server.cookie } });
  assert.equal(await first(), '');
});

test('SIGTERM hangs up first, then leaves', async t => {
  const { server, page, phone } = await startPair(t);
  const { callId } = await startCall(page, phone);
  phone.send('call.state', { callId, state: 'active' });
  await page.next('call.state');
  server.child.kill('SIGTERM');
  assert.deepEqual(await phone.next('call.hangup'), { type: 'call.hangup', callId, reason: 'error' });
  await sleep(300);
  assert.equal(server.child.exitCode, null, 'waits for the phone');
  phone.send('call.state', { callId, state: 'ended', reason: 'error' });
  assert.equal((await page.next('call.state')).state, 'ended');
  assert.deepEqual(await Promise.all([page.closed, phone.closed, server.exit]), [1001, 1001, 0]);
});

test('SIGTERM does not wait for ever', async t => {
  const { server, page, phone } = await startPair(t, { hangup: 300 });
  await startCall(page, phone);
  phone.ws.pause();
  const asked = performance.now();
  server.child.kill('SIGTERM');
  assert.equal((await page.next('call.state')).reason, 'error');
  assert.equal(await server.exit, 0);
  assert.ok(performance.now() - asked < 3000);
});

test('SIGTERM without a call leaves at once', async t => {
  const server = await startServer(t);
  const page = await openPage(server);
  const asked = performance.now();
  server.child.kill('SIGTERM');
  assert.deepEqual(await Promise.all([page.closed, server.exit]), [1001, 0]);
  assert.ok(performance.now() - asked < 900);
});

test('limits slide with time', () => {
  const HOUR = 3600_000;
  const calls = new Limiter({ max: 20, ms: HOUR }, { max: 100, ms: 24 * HOUR });
  let now = 5;
  const go = () => (calls.wait(undefined, now) ? false : Boolean(calls.add(undefined, now)));
  const many = n => Array.from({ length: n }, go).filter(Boolean).length;
  assert.equal(many(30), 20);
  assert.equal(calls.wait(undefined, now), HOUR);
  now += HOUR - 1;
  assert.equal(calls.wait(undefined, now), 1);
  for (let hour = 1; hour < 5; hour++) {
    now = 5 + hour * HOUR;
    assert.equal(many(30), 20);
  }
  now = 5 + 5 * HOUR;
  assert.equal(many(30), 0, 'a hundred in a day');
  assert.equal(calls.wait(undefined, now), 19 * HOUR);
  now = 5 + 24 * HOUR;
  assert.equal(many(30), 20);

  const logins = new Limiter({ max: 2, ms: 10, perKey: true }, { max: 3, ms: 100 });
  logins.add('a', 1);
  const right = logins.add('a', 2);
  assert.deepEqual([logins.wait('a', 3), logins.wait('b', 3)], [8, 0]);
  logins.forget(right);
  assert.equal(logins.wait('a', 3), 0);
  logins.add('b', 4);
  logins.add('c', 5);
  assert.deepEqual([logins.wait('a', 50), logins.wait('d', 50)], [51, 51]);
});
