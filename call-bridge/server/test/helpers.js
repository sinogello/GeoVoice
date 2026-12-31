// Starts the real server as its own process, with random secrets, and talks to it like a page and a phone do.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { hashSecret } from '../auth.js';

export { sleep };
export const ORIGIN = 'https://bridge.test';
export const NUMBER = '01055501234';
export const PHONE = { model: 'Fake 1', version: '1.0', sims: [{ slot: 0, label: '卡 1' }], busy: false };
export const ID = 'fake-phone-1';
export const SHOWN = { id: ID, ...PHONE, can: [], own: false }; // as the pages see it

const PATIENCE = 5000;
const publicDir = mkdtempSync(path.join(tmpdir(), 'call-bridge-'));
writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>test</title>');
const stateDirs = [];
process.on('exit', () => [publicDir, ...stateDirs].forEach(dir => rmSync(dir, { recursive: true })));

export function stateDir() {
  stateDirs.push(mkdtempSync(path.join(tmpdir(), 'call-bridge-state-')));
  return stateDirs.at(-1);
}

export function fakeEnv(extra) {
  const secrets = {
    token: randomBytes(24).toString('base64url'),
    sessionSecret: randomBytes(24).toString('hex'),
    turnSecret: randomBytes(24).toString('hex'),
  };
  const env = {
    PORT: '0',
    PUBLIC_ORIGIN: ORIGIN,
    PHONE_TOKEN_HASH: hashSecret(secrets.token),
    SESSION_SECRET: secrets.sessionSecret,
    ACCESS_CODE_HASH: hashSecret(randomUUID()),
    TURN_SECRET: secrets.turnSecret,
    TURN_HOST: 'turn.test',
    PUBLIC_DIR: publicDir,
    STATE_DIRECTORY: stateDir(),
    NODE_OPTIONS: '--disable-warning=ExperimentalWarning', // of node:sqlite, before Node 24.15
    ...extra,
  };
  return { ...secrets, env };
}

export function runNode(t, file, { env = {}, args = [], input = '' } = {}) {
  const script = fileURLToPath(new URL(`../${file}`, import.meta.url));
  const child = spawn(process.execPath, [script, ...args], { env });
  t.after(() => child.kill('SIGKILL'));
  const run = { child, out: '', err: '' };
  child.stdout.setEncoding('utf8').on('data', text => { run.out += text; });
  child.stderr.setEncoding('utf8').on('data', text => { run.err += text; });
  child.stdin.on('error', () => {}); // it may be gone before it has read anything
  child.stdin.end(input);
  run.exit = once(child, 'close').then(([code]) => code);
  return run;
}

export async function until(probe, what) {
  for (const end = performance.now() + PATIENCE; performance.now() < end; await sleep(5)) {
    const value = probe();
    if (value) return value;
  }
  throw new Error(`waited in vain for ${what}`);
}

// `timers` are milliseconds, named as in config.js.
export async function startServer(t, timers = {}, env = {}) {
  const fake = fakeEnv({ TIMERS: JSON.stringify(timers), ...env });
  const run = runNode(t, 'server.js', { env: fake.env });
  const [, port] = await until(() => {
    if (run.child.exitCode !== null) throw new Error(`the server did not start: ${run.err}`);
    return /^已启动 .*:(\d+)$/m.exec(run.out);
  }, 'the server to start');
  return Object.assign(run, fake, { port, t });
}

// The same server once more. Whoever knew the old one goes on with this one.
export async function restart(server, signal = 'SIGTERM') {
  server.child.kill(signal);
  await server.exit;
  const again = await startServer(server.t, {}, server.env);
  server.port = again.port;
  return again;
}

export function request(server, method, target, { headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port: server.port, method, path: target, headers, agent: false };
    http.request(options, async res => {
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(await res.toArray()).toString() });
    }).on('error', reject).end(body);
  });
}

// What `node ticket.js` prints: a ticket for the admin.
export async function adminTicket({ t, env }) {
  const run = runNode(t, 'ticket.js', { env });
  if (await run.exit !== 0) throw new Error(`no ticket: ${run.err}`);
  return run.out.trim();
}

export async function login(server, ticket, { ip = '192.0.2.1', nonce = randomUUID(), agent = '' } = {}) {
  const body = JSON.stringify({ ticket: ticket ?? await adminTicket(server), nonce });
  return request(server, 'POST', '/api/login', { headers: { 'X-Forwarded-For': ip, 'User-Agent': agent }, body });
}

export const cookieIn = res => res.headers['set-cookie'][0].split(';')[0];
export const getCookie = async (...args) => cookieIn(await login(...args));
export const me = (server, Cookie = server.cookie) => request(server, 'GET', '/api/me', { headers: { Cookie } });

// As it was before there were tickets, good for this many seconds.
export function signedCookie({ sessionSecret, env }, seconds = 30 * 24 * 3600, key = sessionSecret + env.ACCESS_CODE_HASH) {
  const expiry = Math.floor(Date.now() / 1000) + seconds;
  return `__Host-cb=${expiry}.${createHmac('sha256', key).update(`${expiry}`).digest('base64url')}`;
}

// Goes wherever a `server` goes, and is somebody else who is logged in there.
export const as = (server, cookie, more) => Object.assign(Object.create(server), { cookie, ...more });

// Another user, made by the admin on this page.
export async function addUser(server, page, name = '小明') {
  page.send('user.add', { name });
  const { id, ticket } = await page.next('user.ticket');
  return as(server, await getCookie(server, ticket), { id, name, ticket });
}

class Peer {
  inbox = [];

  constructor(ws) {
    this.ws = ws;
    ws.on('message', data => this.inbox.push(JSON.parse(data)));
    this.closed = once(ws, 'close').then(([code]) => code);
  }

  send(type, body) {
    this.ws.send(JSON.stringify({ type, ...body }));
  }

  // Takes the oldest message of this type; others stay in the inbox.
  next(type) {
    return until(() => {
      const at = this.inbox.findIndex(m => m.type === type);
      return at < 0 ? null : this.inbox.splice(at, 1)[0];
    }, type);
  }

  got(type) {
    return this.inbox.filter(m => m.type === type);
  }

  // The next message about this SMS, or about this SMS in this state.
  async sms(id, state) {
    const about = m => m.type === 'sms' && m.messages?.some(sms => sms.id === id && (!state || sms.state === state));
    const { messages, ...rest } = await until(() => {
      const at = this.inbox.findIndex(about);
      return at < 0 ? null : this.inbox.splice(at, 1)[0];
    }, `sms ${state ?? ''}`);
    return { ...messages.find(sms => sms.id === id), ...rest };
  }

  ask(type, body) {
    this.send(type, body);
    return this.next(type);
  }
}

// Resolves once the server has handled everything this side has sent, and everything it has sent to this side is here.
export async function flushed({ ws }) {
  ws.ping();
  await once(ws, 'pong');
}

// Resolves to a Peer, or to the HTTP response that refused the upgrade.
export function open(server, target, headers, options) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}${target}`, { headers, ...options });
    const peer = new Peer(ws);
    ws.on('open', () => resolve(peer));
    ws.on('unexpected-response', (req, res) => {
      resolve({ status: res.statusCode, headers: res.headers });
      req.destroy();
    });
    ws.on('error', reject);
  });
}

export async function openPage(server, options) {
  server.cookie ??= await getCookie(server);
  const page = await open(server, '/ws/client', { Cookie: server.cookie, Origin: ORIGIN }, options);
  page.challenge = (await page.next?.('challenge'))?.challenge; // not if it was refused
  return page;
}

// Connects without saying hello. `id: null` is the daemon 1.0, which does not name itself.
export function connectPhone(server, id = ID, options) {
  return open(server, '/ws/phone', { Authorization: `Bearer ${server.token}`, ...(id !== null && { 'X-Phone-Id': id }) }, options);
}

export async function openPhone(server, { id, hello, ...options } = {}) {
  const phone = await connectPhone(server, id, options);
  phone.send('phone.hello', { ...PHONE, ...hello });
  return phone;
}

// Gives a daemon a token of its own, with the code that this page shows.
export async function pairCaller(server, page, phoneId = ID) {
  const { code } = await page.ask('device.code');
  const { status, body } = await request(server, 'POST', '/caller/pair', { body: JSON.stringify({ code, phoneId }) });
  if (status !== 200) throw new Error(`not paired: ${status}`);
  return JSON.parse(body).token;
}

export async function startPair(t, timers, env) {
  const server = await startServer(t, timers, env);
  const page = await openPage(server);
  await page.next('hello');
  const phone = await openPhone(server);
  await page.next('phones');
  return { server, page, phone };
}

export async function startCall(page, phone, body = { number: NUMBER, mode: 'sim' }) {
  page.send('call.start', body);
  const accepted = await page.next('call.accepted');
  const start = await phone.next('call.start');
  return { callId: accepted.callId, accepted, start };
}

// Resolves once the server has handled everything this page sent before.
export async function settled(page) {
  page.send('call.start', { number: '*', mode: 'sim' });
  await page.next('call.rejected');
}
