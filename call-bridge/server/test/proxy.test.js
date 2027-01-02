// The proxy that the page gives a device. The addresses are examples and the secret is made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proxy } from '../public/proxy.js';

const secret = '-dGhpc19pcy1hX21hZGUtdXBfc2VjcmV0XzMyYnl0ZX';
const make = (host, port = 443, name = 'Pixel 11 Pro', udp = true) => proxy({ name, host, port, secret, udp });

// As the programs read it.
function read(link) {
  const { protocol, username, password, hostname, port, pathname, searchParams, hash } = new URL(link);
  assert.deepEqual([protocol, password, pathname], ['trojan:', '', '']);
  return { ...Object.fromEntries(searchParams), secret: username, hostname, port, name: decodeURIComponent(hash.slice(1)) };
}

test('everything that a program asks for, and nothing about what goes through it', () => {
  const { rows, link } = make('203.0.113.10');
  assert.deepEqual(rows, [
    ['名称', 'Pixel 11 Pro'], ['类型', 'Trojan'], ['服务器', '203.0.113.10'], ['端口', '443'], ['密码', secret],
    ['TLS', '开启，验证证书'], ['传输方式', 'WebSocket'], ['路径', '/share'], ['UDP', '支持。代理软件里有这个开关的，要打开'],
  ]);
  assert.equal(link, `trojan://${secret}@203.0.113.10:443?security=tls&type=ws&path=%2Fshare#Pixel%2011%20Pro`);
});

test('whether there is UDP depends on the app of the phone', () => {
  const row = udp => make('203.0.113.10', 443, 'Pixel 11 Pro', udp).rows.at(-1);
  assert.deepEqual(row(false), ['UDP', '不支持。先更新手机上的“通信中转”']);
  assert.deepEqual(row(null), row(true), 'not heard of yet');
  assert.equal(make('203.0.113.10', 443, 'Pixel 11 Pro', false).link, make('203.0.113.10').link, 'the same one goes on working after the update');
});

test('the link says the same as the rows', () => {
  const same = { security: 'tls', type: 'ws', path: '/share', secret };
  assert.deepEqual(read(make('203.0.113.10').link), { ...same, hostname: '203.0.113.10', port: '443', name: 'Pixel 11 Pro' });
  assert.deepEqual(read(make('example.com', 8443).link), { ...same, hostname: 'example.com', port: '8443', name: 'Pixel 11 Pro' });
  for (const name of ['手机', '小米 14 #2 & 50%', 'a?b=c/d@e']) assert.equal(read(make('example.com', 443, name).link).name, name);
});

test('an IPv6 address has brackets in the link, and none in the field of a program', () => {
  const { rows, link } = make('2001:db8::1');
  assert.equal(Object.fromEntries(rows)['服务器'], '2001:db8::1');
  assert.equal(read(link).hostname, '[2001:db8::1]');
});
