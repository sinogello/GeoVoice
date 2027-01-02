import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { createAccount } from './account.js';
import { createApple } from './apple.js';
import { readToken } from './auth.js';
import { createCallers } from './callers.js';
import { createCodes } from './codes.js';
import { loadConfig } from './config.js';
import { guard, logError, refuse, reply, secure, TEXT } from './http.js';
import { createLogins } from './logins.js';
import { createRelayLink } from './relaylink.js';
import { fileAt, loadPublic } from './static.js';
import { openStore } from './store.js';

let config, files, build, store;
try {
  config = loadConfig(process.env);
  ({ files, build } = loadPublic(config.publicDir));
  store = openStore(config.database);
} catch (error) {
  console.error(`不能启动：${error.message}`);
  process.exit(1);
}

const { access } = store;
const apple = config.barkKey && createApple(config);
const codes = createCodes(config);
const accounts = new Map(); // by the id of the user
const relay = config.shareSocket && createRelayLink(config, store, accounts);

function open(user) {
  accounts.set(user, createAccount(config, store.of(user), {
    apple, build, relay,
    askCode: () => codes.ask(user),
    counted: () => logins.tellUsers(),
    hello: login => ({ ...logins.hello(user, login), ...callers.hello(user) }),
    others: { ...logins.fromPage(user), ...callers.fromPage(user) },
  }));
}

async function close(user) {
  codes.forget(user);
  await accounts.get(user)?.stop();
  accounts.delete(user);
}

const logins = createLogins(config, store, { build, accounts, codes, open, close });
const callers = createCallers(config, store, { accounts, codes });
access.users.all(0).forEach(({ id }) => open(id));
relay?.connect();

secure({
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self' ${config.origin.replace(/^http/, 'ws')}`, // in Safari 'self' does not cover wss
    "media-src 'self' blob:",
    "manifest-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; '),
  'Permissions-Policy': 'microphone=(self)',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

// The app for SMS on a phone.
async function pairDevice(req, res) {
  const found = await codes.check(req, res, /^[0-9a-f]{64}$/);
  if (!found) return;
  const before = access.byPhone.get(found.phoneId), { phones } = accounts.get(found.user);
  if (before?.user !== found.user && !phones.hasRoom()) return reply(res, 507);
  if (before && before.user !== found.user) accounts.get(before.user).phones.leave(before.id);
  phones.pair(res, found);
}

function syncDevice(req, res) {
  const { id } = readToken(req) ?? {};
  const account = accounts.get(id && access.device.get(id)?.user);
  return account ? account.phones.sync(req, res) : reply(res, 401);
}

const routes = {
  // The Mac app says at which address it asks: at another one the page would load, but its socket is refused.
  'GET /healthz': (req, res) => ([undefined, config.origin].includes(req.headers.origin) ? reply(res, 200, TEXT, 'ok') : reply(res, 421)),
  'GET /api/me': logins.me,
  'POST /api/login': logins.login,
  'POST /api/logout': logins.logout,
  'POST /device/pair': pairDevice,
  'POST /device/sync': syncDevice,
  'POST /caller/pair': callers.pair,
};

async function handle(req, res) {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const path = req.url.split('?')[0];
  // Keeps other sites from logging the owner out, or trying tickets and codes from the owner's browser.
  if (method === 'POST' && !['same-origin', undefined].includes(req.headers['sec-fetch-site'])) return reply(res, 403);

  const file = method === 'GET' && fileAt(files, path);
  if (file) {
    const headers = { 'Content-Type': file.type, 'Cache-Control': 'no-cache', ETag: file.etag };
    return req.headers['if-none-match'] === file.etag ? reply(res, 304, headers) : reply(res, 200, headers, file.body);
  }
  const route = routes[`${method} ${path}`];
  return route ? route(req, res) : reply(res, 404, TEXT, '没有这个页面');
}

const server = createServer((req, res) => handle(req, res).catch(error => {
  logError(error);
  if (res.headersSent) res.destroy();
  else reply(res, 500);
}));
server.keepAliveTimeout = 150_000; // longer than Caddy keeps its idle connections, so Caddy is the one to close them
server.on('clientError', (error, socket) => {
  const status = { HPE_HEADER_OVERFLOW: 431, ERR_HTTP_REQUEST_TIMEOUT: 408 }[error.code] ?? 400;
  if (socket.writable) refuse(socket, status);
  else socket.destroy();
});

const sockets = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 64 * 1024, maxFragments: 100, maxBufferedChunks: 1000, closeTimeout: 5000 });

function keepAlive(ws) {
  const beat = setInterval(() => ws.ping(), config.timers.ping);
  const silence = setTimeout(() => ws.terminate(), config.timers.silent);
  for (const event of ['message', 'ping', 'pong']) ws.on(event, () => silence.refresh());
  ws.on('close', () => {
    clearInterval(beat);
    clearTimeout(silence);
  });
  ws.on('error', error => console.log(`连接出错 ${error.code}`)); // `close` follows
}

// Resolves to what to do with the socket, or to { status, headers }, the refusal.
async function admit(req) {
  const path = req.url.split('?')[0];
  if (path === '/ws/client') {
    const login = logins.who(req);
    if (!login) return { status: 401 };
    if (req.headers.origin !== config.origin) return { status: 403 };
    return ws => logins.prove(ws, login, req, () => accounts.get(login.user).bridge.addPage(ws, login.id));
  }
  if (path !== '/ws/phone') return { status: 404 };
  const caller = await callers.who(req);
  if (caller.status) return caller;
  return ws => accounts.get(caller.user).bridge.addPhone(ws, caller.id, caller.own);
}

server.on('upgrade', async (req, socket, head) => {
  socket.on('error', () => {}); // nobody else listens until ws takes over, and an unheard error ends the process
  const enter = await admit(req).catch(error => {
    logError(error);
    return { status: 500 };
  });
  if (typeof enter !== 'function') return refuse(socket, enter.status, enter.headers);
  sockets.handleUpgrade(req, socket, head, ws => {
    keepAlive(ws);
    try {
      enter(ws);
    } catch (error) { // the trouble of one, not the end for everybody
      logError(error);
      ws.terminate();
    }
  });
});

async function stop() {
  console.log('正在停止');
  await Promise.all([...accounts.values()].map(account => account.stop()));
  server.close(() => process.exit());
  setTimeout(() => process.exit(), 1000);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

setInterval(() => guard(store.tidy), config.timers.tidy);
server.listen(config.port, config.host, () => console.log(`已启动 ${config.host}:${server.address().port}`));
