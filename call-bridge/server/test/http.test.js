import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getCookie, login, open, openPage, ORIGIN, request, startServer } from './helpers.js';

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
  + "connect-src 'self' wss://bridge.test; media-src 'self' blob:; manifest-src 'self'; form-action 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'";

function assertSecure({ headers }, what) {
  assert.equal(headers['content-security-policy'], CSP, what);
  assert.equal(headers['permissions-policy'], 'microphone=(self)', what);
  assert.equal(headers['x-content-type-options'], 'nosniff', what);
  assert.equal(headers['referrer-policy'], 'no-referrer', what);
}

function rawRequest(server, text) {
  return new Promise((resolve, reject) => {
    let answer = '';
    net.connect(server.port, '127.0.0.1', function () { this.write(text); })
      .setEncoding('utf8')
      .on('data', part => { answer += part; })
      .on('close', () => {
        const [first, ...lines] = answer.split('\r\n\r\n')[0].split('\r\n');
        const headers = Object.fromEntries(lines.map(line => [line.split(': ')[0].toLowerCase(), line.split(': ')[1]]));
        resolve({ status: Number(first.split(' ')[1]), headers });
      })
      .on('error', reject);
  });
}

test('only the files that were there at start are served, with their types', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-bridge-files-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const types = {
    'index.html': 'text/html; charset=utf-8',
    'app.js': 'text/javascript; charset=utf-8',
    'style.css': 'text/css; charset=utf-8',
    'app.webmanifest': 'application/manifest+json; charset=utf-8',
    'icon.png': 'image/png',
    'icon.svg': 'image/svg+xml',
    'deep/er/part.js': 'text/javascript; charset=utf-8',
  };
  for (const name of [...Object.keys(types), '.env', '.git/config.js']) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), `content of ${name}`);
  }
  symlinkSync('/etc/hosts', path.join(dir, 'hosts.txt'));
  symlinkSync(path.dirname(fileURLToPath(import.meta.url)), path.join(dir, 'linked'));

  const server = await startServer(t, {}, { PUBLIC_DIR: dir });
  writeFileSync(path.join(dir, 'late.js'), 'added after the start');

  for (const [name, type] of [...Object.entries(types), ['', types['index.html']], ['app.js?v=2', types['app.js']]]) {
    const res = await request(server, 'GET', `/${name}`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers['content-type'], type, name);
    assert.equal(res.headers['cache-control'], 'no-cache', name);
    assert.equal(res.body, `content of ${name.split('?')[0] || 'index.html'}`);
  }
  for (const target of [
    '/../server.js', '/../package.json', '/deep/../../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/..\\server.js',
    '//etc/hosts', '/etc/hosts', '/hosts.txt', '/linked', '/linked/helpers.js', '/.env', '/.git/config.js', '/late.js', '/deep', '/deep/', '/index.html/',
    '/server.js', '/__proto__', '/constructor', '/ws/client',
  ]) {
    assert.equal((await request(server, 'GET', target)).status, 404, target);
  }
  assert.equal((await request(server, 'POST', '/index.html')).status, 404);

  const { headers: { etag } } = await request(server, 'GET', '/app.js');
  const again = await request(server, 'GET', '/app.js', { headers: { 'If-None-Match': etag } });
  assert.deepEqual([again.status, again.body], [304, '']);
  const head = await request(server, 'HEAD', '/app.js');
  assert.deepEqual([head.status, head.headers.etag, head.body], [200, etag, '']);
});

// WebKit does not ask again for what the page before has preloaded, and a page made of old and new scripts does not start.
test('scripts and styles have another address in every build of the page', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-bridge-files-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const page = build => `<link rel="stylesheet" href="${build}/style.css" media="print"><link rel="icon" href="/icon.svg"><link rel="modulepreload" href="${build}/text.js"><script type="module" src="${build}/app.js"></script><a href="/x.js/">x</a>`;
  for (const [name, content] of Object.entries({ 'index.html': page(''), 'style.css': 'a{}', 'icon.svg': '<svg/>', 'text.js': 'export {}', 'app.js': "import './text.js'" })) {
    writeFileSync(path.join(dir, name), content);
  }
  const start = async () => {
    const server = await startServer(t, {}, { PUBLIC_DIR: dir }), { body, headers } = await request(server, 'GET', '/');
    const [, build] = /src="\/([\w-]{12})\/app\.js"/.exec(body);
    assert.equal(body, page(`/${build}`));
    for (const [name, content] of [['app.js', "import './text.js'"], ['text.js', 'export {}'], ['style.css', 'a{}']]) {
      for (const at of [`/${build}/${name}`, `/${'o'.repeat(12)}/${name}`, `/${name}`]) assert.equal((await request(server, 'GET', at)).body.slice(0, content.length), content, at);
    }
    for (const at of [`/${build}`, `/${build}/${build}/app.js`, `/${build.slice(1)}/app.js`, `/${build}//app.js`, `/${build}/../server.js`]) assert.equal((await request(server, 'GET', at)).status, 404, at);
    return { build, etag: headers.etag, hello: (await (await openPage(server)).next('hello')).build };
  };
  const first = await start();
  assert.deepEqual(await start(), first);
  assert.equal(first.hello, first.build, 'an open page compares the same word');
  writeFileSync(path.join(dir, 'text.js'), 'export {} // other');
  const second = await start();
  assert.ok(second.build !== first.build && second.etag !== first.etag, 'the page is another one as well');
});

test('every response carries the security headers', async t => {
  const server = await startServer(t);
  const Cookie = await getCookie(server);
  const { headers: { etag } } = await request(server, 'GET', '/');
  const wrongPhone = { Authorization: 'Bearer wrong' };
  const responses = {
    page: [200, await request(server, 'GET', '/')],
    unchanged: [304, await request(server, 'GET', '/', { headers: { 'If-None-Match': etag } })],
    missing: [404, await request(server, 'GET', '/nothing')],
    health: [200, await request(server, 'GET', '/healthz')],
    healthHere: [200, await request(server, 'GET', '/healthz', { headers: { Origin: ORIGIN } })],
    healthElsewhere: [421, await request(server, 'GET', '/healthz', { headers: { Origin: 'https://other.test' } })],
    me: [204, await request(server, 'GET', '/api/me', { headers: { Cookie } })],
    stranger: [401, await request(server, 'GET', '/api/me')],
    login: [204, await login(server)],
    wrongCode: [401, await login(server, 'wrong')],
    badBody: [400, await request(server, 'POST', '/api/login', { body: 'x' })],
    bigBody: [413, await request(server, 'POST', '/api/login', { body: 'x'.repeat(2000) })],
    endlessBody: [413, await rawRequest(server, `POST /api/login HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n7d0\r\n${'x'.repeat(2000)}\r\n`)],
    logout: [204, await request(server, 'POST', '/api/logout')],
    pageRefused: [401, await open(server, '/ws/client', { Origin: ORIGIN })],
    originRefused: [403, await open(server, '/ws/client', { Cookie, Origin: 'https://evil.test' })],
    phoneRefused: [401, await open(server, '/ws/phone', wrongPhone)],
    noSuchSocket: [404, await open(server, '/ws/other', { Cookie, Origin: ORIGIN })],
    garbage: [400, await rawRequest(server, 'not http at all\r\n\r\n')],
    hugeHeader: [431, await rawRequest(server, `GET / HTTP/1.1\r\nHost: x\r\nX: ${'x'.repeat(20_000)}\r\n\r\n`)],
  };
  for (const [what, [status, res]] of Object.entries(responses)) {
    assert.equal(res.status, status, what);
    assertSecure(res, what);
  }
  const health = responses.health[1];
  assert.equal(health.body, 'ok');
});

const realPublic = fileURLToPath(new URL('../public', import.meta.url));
test('the real web page is served', { skip: !existsSync(path.join(realPublic, 'index.html')) && 'public/ is not there yet' }, async t => {
  const server = await startServer(t, {}, { PUBLIC_DIR: '' });
  const files = readdirSync(realPublic, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
    .map(entry => path.relative(realPublic, path.join(entry.parentPath, entry.name)));
  for (const name of files) {
    const res = await request(server, 'GET', `/${name}`);
    assert.equal(res.status, 200, name);
    assert.notEqual(res.headers['content-type'], 'application/octet-stream', `no type for ${name}`);
  }
});
