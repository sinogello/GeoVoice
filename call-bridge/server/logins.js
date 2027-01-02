// Who may come in: the logins of every user, the keys of their devices, the tickets that make another one, and the users themselves. See
// "Users" in PROTOCOL.md.
import { createHmac, randomBytes, randomInt, timingSafeEqual, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { clearedCookie, clientIp, clientNet, cookieOf, oldCookie, readCookie, sha256 } from './auth.js';
import { guard, logError, readJson, reply, replyJson } from './http.js';
import { Limiter } from './limiter.js';
import { send } from './pages.js';

export const ADMIN = 1;
const OLDER = 'older'; // in place of an id: all that were logged in with the access code and have not been here since
const MONTH = 30 * 24 * 3600_000; // that long a cookie was good then
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const inOneForm = text => text.normalize('NFKC').toUpperCase().replace(/[\s\p{Pd}\p{Cf}]/gu, '').replace(/[IL]/g, '1').replaceAll('O', '0');

// The name that somebody gives to a user, or to a device that goes online through a phone.
export const tidy = name => (typeof name === 'string' ? name.replace(/\p{Cc}/gu, '').trim() : '');
export const isName = m => tidy(m.name) && [...tidy(m.name)].length <= 30;

// Returns the ticket as it is shown. The one before is no good any more. `by`: the login on whose page it is made.
export function createTicket({ access, transaction }, user, ms, by = null) {
  const ticket = Array.from({ length: 12 }, () => ALPHABET[randomInt(32)]).join('');
  transaction(() => access.setTicket.run(sha256(ticket), Date.now() + ms, by, user));
  return ticket.match(/.{4}/g).join('-');
}

// How every P-256 key begins that a browser or the Mac app sends, the 64 bytes of its point follow. Nothing else gets to OpenSSL: with a key that
// has the point at infinity in it Node ends the process, and nobody can catch that.
const P256 = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d03010703420004', 'hex');

// The public key in what a page has answered to a challenge, or null if it is not signed with the private one.
function keyIn(m, challenge) {
  if (typeof m?.key !== 'string' || typeof m.signature !== 'string') return null;
  const key = Buffer.from(m.key, 'base64');
  if (key.length !== P256.length + 64 || !key.subarray(0, P256.length).equals(P256)) return null;
  try {
    const how = { key, format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363' };
    return verify('sha256', Buffer.from(`geovoice login ${challenge}`), how, Buffer.from(m.signature, 'base64')) ? key : null;
  } catch {
    return null; // its point is not on the curve
  }
}

const SYSTEMS = { iPhone: /iPhone/, iPad: /iPad/, Android: /Android/, Mac: /Macintosh/, Windows: /Windows/, Linux: /Linux|X11/ };
const BROWSERS = { GeoVoice: /GeoVoice\//, 微信: /MicroMessenger/, Edge: /Edg/, Firefox: /Firefox|FxiOS/, Chrome: /Chrome|CriOS/, Safari: /Safari/ };
const parse = data => {
  try { return JSON.parse(data); } catch { return null; }
};
const which = (kinds, agent) => Object.keys(kinds).find(name => kinds[name].test(agent));
const UNKNOWN = '未知设备', NOT_YOU = '如果不是你，请到网页的“设置”→“登录的设备”里移除它。';
const nameOf = ({ headers: { 'user-agent': agent = '' } }) => [which(SYSTEMS, agent), which(BROWSERS, agent)].filter(Boolean).join(' · ');

// `accounts`: by user, what runs for them. `open(user)` makes one, `close(user)` resolves once it has come to an end.
export function createLogins(config, store, { build, accounts, codes, open, close }) {
  const { access, transaction, wipe } = store;
  // Of wrong tickets. A right one always gets in, or strangers could keep everybody out. It is long and random, so nobody finds one by trying.
  const failures = new Limiter({ max: 5, ms: 10 * 60_000, perKey: true }, { max: 1000, ms: 3600_000 });
  // How often the owner hears that a device has another key: two with the same cookie could take turns until somebody touches the page.
  const changes = new Limiter({ max: 3, ms: 3600_000, perKey: true });
  const sockets = new Map(); // login -> its open pages
  const loginOf = new WeakMap(); // and the other way round
  const challenges = new WeakMap(); // page -> what it has been asked to sign
  const told = new Map(); // user -> the logins as the pages know them
  const leaving = new Set(); // users who are being removed
  let toldUsers = null;

  // ---- who it is

  // Whoever still has a cookie from the time of the access code is the admin. The same cookie always makes the same login.
  function adopt(req) {
    const old = config.oldKey && oldCookie(config.oldKey, req);
    if (!old) return null;
    const derive = what => createHmac('sha256', config.oldKey).update(`${what} ${old}`).digest('base64url');
    const id = derive('login').slice(0, 12), secret = derive('secret');
    if (!access.login.get(id)) {
      if (!older()) return null;
      const name = nameOf(req), now = Date.now();
      transaction(() => access.enter.run(id, ADMIN, sha256(secret), name, now, now, 0));
      guard(() => accounts.get(ADMIN).bark?.entered('以前登录过的设备又打开了', `${name || UNKNOWN}。服务器升级后第一次打开，不用重新登录。${NOT_YOU}`));
    }
    return { id, secret };
  }

  function older() {
    if (!config.oldKey) return false;
    const { since, over } = access.older.get();
    return !over && Date.now() < since + MONTH;
  }

  // Resolves to { id, user, secret }, or null.
  function who(req) {
    const { id, secret } = readCookie(req) ?? adopt(req) ?? {};
    const login = id && access.login.get(id);
    return login?.secret && timingSafeEqual(sha256(secret), login.secret) ? { id, secret, user: login.user } : null;
  }

  const visit = (id, req) => transaction(() => access.visit.run(Date.now(), nameOf(req), id));

  function me(req, res) {
    const login = who(req);
    if (!login) return reply(res, 401);
    reply(res, 204, { 'Set-Cookie': cookieOf(login) });
    guard(() => {
      visit(login.id, req);
      tell(login.user);
    });
  }

  async function login(req, res) {
    const body = await readJson(req, res, 1024);
    if (!body) return;
    // An open page from before v7 calls it `code`, and has no nonce.
    const { ticket = body.code, nonce = randomBytes(12).toString('hex') } = body;
    if (typeof ticket !== 'string' || typeof nonce !== 'string' || !/^[\w-]{16,64}$/.test(nonce)) return reply(res, 400);
    const ip = clientIp(req), typed = inOneForm(ticket), mark = sha256(nonce), now = Date.now();
    const found = access.byTicket.get(sha256(typed)); // { user, until, by, login, nonce }
    const again = found?.login && timingSafeEqual(found.nonce, mark);
    const reason = !found ? 'wrong' : found.login && !again ? 'used' : now >= found.until ? 'expired' : null;
    if (reason === 'wrong') {
      const from = clientNet(req), wait = failures.wait(from);
      if (wait) return reply(res, 429, { 'Retry-After': Math.ceil(wait / 1000) });
      failures.add(from);
    }
    if (reason) {
      console.log(`登录失败 ${ip} ${reason}`);
      return replyJson(res, { reason }, 401);
    }
    // Made of what the page sends, so that it gets the same cookie however often it asks: an answer can get lost, or come late.
    const secret = createHmac('sha256', typed).update(nonce).digest('base64url');
    const id = found.login ?? randomBytes(9).toString('base64url'), name = nameOf(req);
    const before = !again && readCookie(req) && who(req); // a browser that has lost its key; the new cookie takes the place of that one
    if (!again) {
      transaction(() => {
        if (found.user !== ADMIN) access.forgetEnded.run(found.user); // nobody else can have a cookie from the time of the access code
        access.enter.run(id, found.user, sha256(secret), name, now, now, now); // the ticket has just been typed
        access.useTicket.run(id, mark, found.user);
      });
      console.log(`已登录，用户 ${found.user}，${ip}`);
    }
    reply(res, 204, { 'Set-Cookie': cookieOf({ id, secret }) });
    if (again) return;
    guard(() => announce(found, name || UNKNOWN));
    if (before) guard(() => end(before.user, before.id));
    guard(() => thin(found.user));
    guard(() => tell(found.user));
  }

  // The cookie of a page has said who it is, and now the key of its device has to prove it, on every connection: whoever has got hold of a
  // cookie gets no further. Then `enter` is called. A device that has no key yet comes in without, and sends it in a moment.
  function prove(ws, login, req, enter) {
    const challenge = randomBytes(32).toString('base64url');
    challenges.set(ws, challenge);
    send(ws, { type: 'challenge', challenge });
    const come = () => {
      guard(() => opened(ws, login, req));
      enter();
    };
    if (!access.login.get(login.id).key) return come();
    const late = setTimeout(() => ws.terminate(), config.timers.proof);
    // A page from before there were keys does not know the question. All this tells it is that there are newer files, so it loads anew.
    const old = setTimeout(() => send(ws, { type: 'hello', old: true, build, phones: [], call: null }), config.timers.outdated);
    ws.on('close', () => [late, old].forEach(timer => clearTimeout(timer)));
    ws.once('message', data => guard(() => {
      clearTimeout(old);
      if (isProof(ws, login, parse(data))) {
        clearTimeout(late);
        return come();
      }
      console.log(`设备的密钥不对，用户 ${login.user}，${clientIp(req)}`);
      ws.close(4401, 'key');
    }));
  }

  function isProof(page, { id, user }, m) {
    const key = keyIn(m, challenges.get(page)), login = access.login.get(id);
    if (!key || !login?.secret) return false;
    if (login.key && key.equals(login.key)) return true;
    // Safari deletes what a page keeps, but not its cookie, once nobody has touched the page for 7 days. Only then another key does as well.
    const isLost = login.touched !== null && Date.now() - login.touched > config.timers.untouched;
    if (login.key && !isLost) return false;
    transaction(() => access.setKey.run(key, m.chip === true ? 1 : 0, id));
    // Whoever else is in, with the cookie alone or with the key before, has to come again and prove it.
    for (const other of sockets.get(id) ?? []) if (other !== page) other.terminate();
    guard(() => tell(user));
    if (login.key && !changes.wait(id)) guard(() => {
      changes.add(id);
      console.log(`登录着的设备换了密钥，用户 ${user}`); // not everybody has Bark
      accounts.get(user).bark?.entered('登录着的设备换了密钥', `${list(user).find(one => one.id === id).name || UNKNOWN}。很久没有碰过网页，浏览器会把旧的删掉。${NOT_YOU}`);
    });
    return true;
  }

  // A ticket that the admin has sent to somebody can have been read on its way, and used before they did.
  function announce({ user, by }, device) {
    accounts.get(user).bark?.entered('有新设备登录', `${device}。${NOT_YOU}`);
    if (user === ADMIN || access.login.get(by)?.user !== ADMIN) return;
    accounts.get(ADMIN).bark?.entered(`${access.user.get(user).name} 登录了`, `${device}。如果不是本人，请到网页的“设置”→“用户”里停用，再给本人新的登录码。`);
  }

  // A ticket that was made here stays good: it may be for the device that takes the place of this one.
  function logout(req, res) {
    const login = who(req);
    reply(res, 204, { 'Set-Cookie': clearedCookie });
    if (login) guard(() => end(login.user, login.id));
  }

  // ---- what the pages know

  const list = user => access.logins.all(user).map(login => ({ ...login, online: sockets.has(login.id) }));
  const users = () => access.users.all(Date.now()).map(user => ({ ...user }));
  const quiet = ({ seenAt, ...rest }) => rest; // the time alone is no news

  const devices = user => ({ logins: list(user), older: user === ADMIN && older() });

  function tell(user) {
    const news = devices(user), known = { ...news, logins: news.logins.map(quiet) };
    if (!isDeepStrictEqual(known, told.get(user))) {
      told.set(user, known);
      accounts.get(user)?.tellPages({ type: 'logins', ...news });
    }
    tellUsers();
  }

  function tellUsers() {
    const all = users(), known = all.map(quiet);
    if (isDeepStrictEqual(known, toldUsers)) return;
    toldUsers = known;
    accounts.get(ADMIN).tellPages({ type: 'users', users: all });
  }

  const hello = (user, login) => {
    const { name } = access.user.get(user);
    return { user: { id: user, name, admin: user === ADMIN }, login, ...devices(user), users: user === ADMIN ? users() : null };
  };

  // A page of this login is open now.
  function opened(ws, { id, user }, req) {
    if (!sockets.has(id)) sockets.set(id, new Set());
    sockets.get(id).add(ws);
    loginOf.set(ws, id);
    visit(id, req);
    ws.on('close', () => {
      sockets.get(id)?.delete(ws);
      if (sockets.get(id)?.size) return;
      sockets.delete(id);
      guard(() => {
        visit(id, req);
        tell(user);
      });
    });
    tell(user);
  }

  // ---- what the pages may do

  // `lost`: somebody else may have the device, and may have made tickets on it, as the admin even for others.
  function end(user, id, lost) {
    const { changes } = transaction(() => {
      const ended = access.end.run(id, user);
      if (ended.changes) access.spoilTicket.run(id); // the one that let it in: a repeated request would get the cookie again
      if (ended.changes && lost) access.spoilTicketsBy.run(id);
      return ended;
    });
    if (!changes) return;
    if (lost) codes.forget(user); // it may be on the screen there
    cut(user, id);
    tell(user);
  }

  // Nobody has that many devices. Those that are not here, and have not been for the longest, go.
  function thin(user) {
    const all = list(user).reverse().sort((a, b) => b.online - a.online || b.seenAt - a.seenAt);
    all.slice(config.limits.logins).forEach(({ id }) => end(user, id));
  }

  function endOlder() {
    transaction(() => access.endOlder.run());
    tell(ADMIN);
  }

  // At once: whoever has the device may be somebody else.
  function cut(user, id) {
    const open = sockets.get(id) ?? [];
    sockets.delete(id);
    for (const ws of open) accounts.get(user).bridge.cut(ws);
  }

  function lock(user) {
    const ids = access.logins.all(user).map(({ id }) => id);
    transaction(() => {
      access.endAll.run(user);
      access.noTicket.run(user);
      access.pauseSharing.run(user); // on what they have lost there can be the secret of a client as well
    });
    codes.forget(user);
    ids.forEach(id => cut(user, id));
    accounts.get(user).phones.tell();
    accounts.get(user).bark?.off(); // else it goes on to the iPhone that they may have lost, and they cannot get in to stop it
  }

  function giveTicket(page, user, ms, answer) {
    const ticket = createTicket(store, user, ms, loginOf.get(page));
    tellUsers();
    send(page, { ...answer, ticket, seconds: ms / 1000 });
  }

  const isUser = m => Number.isSafeInteger(m.id) && accounts.has(m.id) && !leaving.has(m.id);
  const isOther = m => isUser(m) && m.id !== ADMIN;
  const { loginTicket, userTicket } = config.timers;

  const fromPage = user => ({
    'login.ticket': [() => true, page => giveTicket(page, user, loginTicket, { type: 'login.ticket' })],
    'login.key': [() => true, (page, m) => isProof(page, { id: loginOf.get(page), user }, m)], // the first one of this device
    'login.touched': [() => true, page => transaction(() => access.touch.run(Date.now(), loginOf.get(page)))],
    'login.end': [m => typeof m.id === 'string', (page, { id }) => (user === ADMIN && id === OLDER ? endOlder() : end(user, id, true))],
    ...(user === ADMIN && {
      'user.add': [isName, (page, { name }) => {
        const { id } = transaction(() => access.addUser.get(tidy(name), Date.now()));
        open(id);
        giveTicket(page, id, userTicket, { type: 'user.ticket', id });
      }],
      'user.ticket': [isUser, (page, { id }) => giveTicket(page, id, userTicket, { type: 'user.ticket', id })],
      'user.name': [m => isUser(m) && isName(m), (page, { id, name }) => {
        transaction(() => access.rename.run(tidy(name), id));
        tellUsers();
      }],
      'user.lock': [isOther, (page, { id }) => {
        lock(id);
        tell(id);
      }],
      // Locked first, which can be undone. This cannot.
      'user.remove': [m => isOther(m) && !access.logins.all(m.id).length, (page, { id }) => { erase(id).catch(logError); }],
    }),
  });

  // First nobody of them gets in any more, then what runs for them ends, a call as well, and then everything goes.
  async function erase(id) {
    leaving.add(id);
    try {
      lock(id);
      transaction(() => access.disarm.forEach(step => step.run(id)));
      await close(id);
      wipe(() => access.remove.forEach(step => step.run(id)));
    } finally {
      leaving.delete(id);
    }
    told.delete(id);
    tellUsers();
  }

  return { who, me, login, logout, prove, hello, tellUsers, fromPage };
}
