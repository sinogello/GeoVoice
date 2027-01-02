// `node share/relay.js` as it runs on the server: how it starts and ends, what it writes, and that no nonsense stops it.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { runNode } from './helpers.js';
import { clientHash, FakeClient } from './relayclient.js';
import { FakeMain, runRelay, shortDir, sleep, startAll, until } from './relaymain.js';

const start = runRelay;

test('at its end the relay reports what is open, and waits until that is stored', async t => {
  const { relay, main, go } = await startAll(t, { start });
  const client = go({ data: 'x'.repeat(700) });
  await until(() => client.received === 700, 'the echo');
  relay.child.kill('SIGTERM');
  assert.deepEqual((await main.next('usage')).clients, [{ id: 1, down: 700, up: 700, twice: 0 }]);
  assert.equal(await relay.exit, 0);
  await client.closed;
  assert.match(relay.out, /^已启动\n正在停止\n$/);
  assert.equal(relay.err, '');
});

test('the relay starts again where an earlier run has left its sockets, and the phone comes back by itself', async t => {
  const first = await startAll(t, { start, phone: { scale: 0.02 } });
  const client = first.go({ data: 'x' });
  await until(() => client.received === 1, 'the echo');
  first.relay.child.kill('SIGKILL');
  await Promise.all([first.relay.exit, client.closed, first.main.closed]);
  assert.ok(existsSync(first.relay.control));
  const relay = await runRelay(t, { dir: first.relay.dir });
  const main = new FakeMain(relay.control);
  main.phones = first.main.phones;
  await main.connect();
  await until(() => first.phone.free.length === 8, 'the phone');
  const again = new FakeClient(relay.at, { data: 'x' });
  await until(() => again.received === 1, 'the echo');
  main.close();
});

test('without its directory or with a wrong setting it does not start, and says why', async t => {
  const dir = shortDir(t);
  const says = async env => {
    const run = runNode(t, 'share/relay.js', { env });
    assert.equal(await run.exit, 1);
    return run.err.trim();
  };
  assert.equal(await says({}), '不能启动：缺少环境变量 RUNTIME_DIRECTORY');
  assert.equal(await says({ RUNTIME_DIRECTORY: dir, TIMERS: '{"wiat":1}' }), '不能启动：环境变量格式不对 TIMERS');
  assert.equal(await says({ RUNTIME_DIRECTORY: dir, LIMITS: '{"used":0}' }), '不能启动：环境变量格式不对 LIMITS');
  assert.match(await says({ RUNTIME_DIRECTORY: path.join(dir, 'nowhere') }), /^不能启动：/);
});

test('a main program that does not read is cut off', async t => {
  const { relay, main, phone, go } = await startAll(t, { start });
  phone.result = 4;
  main.set({ clients: [{ id: 'x'.repeat(200_000), hash: clientHash('secret') }] }); // each failure is a line with this in it
  await sleep(50);
  main.socket.pause();
  for (let i = 0; i < 12; i++) await go().closed;
  main.socket.resume();
  await main.closed;
  const next = new FakeMain(relay.control);
  next.phones = main.phones;
  await next.connect();
  await next.wanted();
  next.close();
});

test('no nonsense stops it, from the main program, from a phone or from a stranger', async t => {
  const { relay, main, phone, key, open, go } = await startAll(t, { start });
  main.phones[0].clients.push({ id: 2, hash: clientHash('other') });
  const list = JSON.stringify({ type: 'list', calls: false, phones: main.phones });
  const lines = ['{"type":"list"', '', 'null', '7', '{"type":"list","phones":7}', '{"type":"list","phones":[{"id":"fake-phone-1"}]}', '{"type":"something"}', '{"type":"stored"}'];
  main.socket.write(`${lines.join('\n')}\n${list.slice(0, 50)}`);
  const early = go({ data: 'x' });
  await until(() => early.text === 'x', 'the echo: the last list that made sense still counts');
  main.socket.write(`${list.slice(50)}\n`);
  await sleep(50);

  const raw = (...text) => new Promise(resolve => {
    let answer = '';
    const socket = connect(relay.at.path).setEncoding('latin1');
    socket.on('data', part => { answer += part; }).on('error', () => {}).on('close', () => resolve(answer));
    socket.end(text.join('\r\n'));
  });
  const asPhone = ['GET /share/phone HTTP/1.1', 'Host: bridge.test', 'Connection: Upgrade', 'Upgrade: geovoice-share', `Authorization: Bearer ${key}`];
  const refused = /^HTTP\/1.1 400 /;
  assert.equal(await raw('\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03'), '');
  assert.match(await raw('GET /share HTTP/1.1', 'Host: bridge.test', 'Connection: Upgrade', 'Upgrade: websocket', '', ''), refused);
  assert.match(await raw(...asPhone, '', ''), refused);
  assert.match(await raw(...asPhone, `Share-Session: ${open}.0`, 'Share-Via: wifi', '', 'hello'), refused);
  const garbled = go({ data: 'x' });
  await until(() => garbled.received === 1, 'the echo');
  garbled.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // no frame that there is
  await garbled.closed;

  const client = go({ secret: 'other', data: 'x' });
  await until(() => client.text === 'x', 'the echo');
  assert.equal(relay.child.exitCode, null);
  assert.match(relay.err, /^(出错 \w+Error .*\n)+$/); // by their kind and place only
  assert.equal(phone.state, 'ready');
});

test('nobody hears where a client goes: not the log, and not the main program', async t => {
  const { relay, main, phone, go } = await startAll(t, { start, timers: { report: 50 } });
  const host = 'hidden.example.com';
  for (const result of [1, 2, 3, 4, 5, 9]) {
    phone.result = result;
    await go({ host, data: host }).closed;
  }
  phone.result = 0;
  const client = go({ host, data: host });
  await until(() => client.received > 0, 'the echo');
  await client.send(Buffer.alloc(1024 * 1024 + 1));
  await client.closed;
  await go({ head: Buffer.from(`${'0'.repeat(56)}\r\n${host}`) }).closed;
  await main.next('usage');
  relay.child.kill('SIGTERM');
  await relay.exit;
  const said = relay.out + relay.err + JSON.stringify(main.inbox);
  assert.equal(said.includes('hidden'), false);
  assert.equal(said.includes(clientHash('secret')), false);
  assert.equal(relay.err, '');
});
