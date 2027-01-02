// The phones with the app 通信中转: pairing, their tokens, and the one request each of them keeps open.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readToken, sha256 } from './auth.js';
import { guard, readJson, reply, replyJson } from './http.js';
import { Limiter } from './limiter.js';
import { send as tellPage } from './pages.js';

const SYNC_LIMIT = 1024 * 1024;
const MAX_EVENTS = 100; // the app reports 20 at most
const MAX_WAIT = 300;

const text = (value, max = 100) => (typeof value === 'string' ? value.replaceAll('\0', '').slice(0, max) : '');
const whole = (value, other) => (Number.isSafeInteger(value) ? value : other);

const cleanLine = line => ({
  sub: whole(line?.sub, -1), slot: whole(line?.slot, -1), carrier: text(line?.carrier), name: text(line?.name), number: text(line?.number, 30),
  country: /^[a-z]{2}$/i.test(line?.country) ? line.country.toLowerCase() : '',
});

// `drop(id)` ends the connection of the call program on this phone, because its token has ended. `sharing`: see sharing.js, null if the server does
// not offer that.
export function createPhones(config, store, { share, tellPages }, sms, { askCode, counted, drop, sharing }) {
  const { q, transaction } = store;
  const syncs = new Limiter({ max: config.limits.syncs, ms: 60_000, perKey: true }, { max: config.limits.allSyncs, ms: 60_000 }); // ends any loop between phone and server
  let bodies = 0; // of requests that are on their way: they are in memory
  const held = new Map(); // device id -> { res, timer }
  const recent = new Map(); // device id -> timer; also online for a while after its last answer
  let told = null;

  const online = id => held.has(id) || recent.has(id);

  function answered(id) {
    clearTimeout(recent.get(id));
    recent.set(id, setTimeout(() => {
      recent.delete(id);
      guard(tell);
    }, config.timers.offline).unref());
  }

  function list() {
    const lines = q.lines.all().map(line => ({ ...line, active: line.active === 1 }));
    return q.devices.all().map(({ paired, canSend, problems, telegram, wish, ...device }) => ({
      ...device, paired: paired === 1, canSend: canSend === 1, problems: JSON.parse(problems), online: online(device.id),
      telegram: telegram === null ? null : (wish ?? telegram) === 1, telegramWaits: (wish ?? telegram) !== telegram,
      share: sharing?.show(device.id) ?? null,
      lines: lines.filter(line => line.device === device.id).map(({ device: _, ...line }) => line),
    }));
  }

  function tell(paired) {
    sharing?.tellRelay(); // first: whoever is not in its list any more has to go at once
    const devices = list();
    const shown = devices.map(({ seenAt, ...device }) => device); // the time alone is no news
    if (!paired && isDeepStrictEqual(shown, told)) return;
    told = shown;
    tellPages({ type: 'devices', devices, paired });
  }

  // ---- pairing

  function pair(res, { phoneId, phone }) {
    const secret = randomBytes(32).toString('base64url');
    const { id, changed } = transaction(() => {
      const known = q.byPhone.get(phoneId)?.id;
      const id = known ?? randomBytes(9).toString('base64url');
      q.pair.run(id, phoneId, sha256(secret), Date.now());
      const changed = known ? sms.giveUp(id, false) : [];
      update(id, phone);
      return { id, changed };
    });
    release(id); // the request of the old token; a 401 would make the app give up the token it is just getting
    console.log(`已配对 ${id.slice(0, 4)}`);
    replyJson(res, { token: `${id}.${secret}` });
    drop(id); // it comes again once the app has given it the new token
    answered(id);
    changed.forEach(sms.tell);
    tell(id);
    counted();
  }

  // `also` goes into the same transaction, `status` answers a request that is being held.
  function remove(id, status, also = () => {}) {
    const changed = transaction(() => {
      if (!q.forget.run(id).changes) return null; // it is not one of these
      also();
      return sms.giveUp(id, true);
    });
    if (!changed) return;
    release(id, status);
    drop(id);
    sharing?.forget(id);
    clearTimeout(recent.get(id));
    recent.delete(id);
    changed.forEach(sms.tell);
    tell();
    counted();
  }

  // The phone hears of it with the answer to its request, or to its next one if it is not there. Also if it has said the same before:
  // it may just be doing what the owner wanted a moment ago.
  function switchTelegram(page, { id, on }) {
    if (transaction(() => q.switchTelegram.run(Number(on), id)).changes) release(id);
    tell();
  }

  function wishOf(id) {
    const { telegram } = q.wish.get(id) ?? {};
    return { ...(typeof telegram === 'number' && { telegram: telegram === 1 }), ...sharing?.wish(id) };
  }

  // ---- the one request

  // The device id if the token is right.
  function caller(req) {
    const { id, secret } = readToken(req) ?? {};
    const right = id && q.secret.get(id)?.secret;
    return right && timingSafeEqual(sha256(secret), right) ? id : null;
  }

  function update(id, phone) {
    q.seen.run(Date.now(), id);
    if (!phone || typeof phone !== 'object') return;
    const problems = Array.isArray(phone.problems) ? phone.problems.filter(word => typeof word === 'string' && /^[a-z_]{1,30}$/.test(word)).slice(0, 10) : [];
    const telegram = typeof phone.telegram === 'boolean' ? Number(phone.telegram) : null;
    q.info.run(text(phone.model), text(phone.version), Number(phone.canSend === true), JSON.stringify(problems), telegram, id);
    sharing?.heard(id, phone.share);
    if (!Array.isArray(phone.lines)) return; // the app may not read them
    q.unplug.run(id);
    const { lines: max } = config.limits;
    for (const { sub, slot, carrier, name, number, country } of phone.lines.slice(0, max).map(cleanLine)) if (sub >= 0) q.plug.run(max, id, sub, slot, carrier, name, number, country);
  }

  async function sync(req, res) {
    const id = caller(req);
    if (!id) return reply(res, 401);
    const pause = bodies < config.limits.bodies && !share.isUsedUp() ? syncs.wait(id) : 5000;
    if (pause) return reply(res, 429, { 'Retry-After': Math.ceil(pause / 1000) });
    syncs.add(id);
    bodies++;
    const body = await readJson(req, res, SYNC_LIMIT).finally(() => { bodies--; });
    if (!body) return;
    if (!caller(req)) return reply(res, 401); // removed while the body was on its way
    share.use(() => take(id, body, res));
  }

  function take(id, body, res) {
    const events = Array.isArray(body.events) ? body.events : [];
    // The app sends each of them alone then, so that only what cannot be stored stays out.
    if (events.length > MAX_EVENTS || !sms.hasRoom(events)) return reply(res, 413);
    const now = Date.now();
    // All or nothing: an error in here has to end in a 500, because the phone deletes what a 200 has confirmed.
    const { send, changed } = transaction(() => {
      update(id, body.phone);
      const stored = sms.take(id, events, now);
      const { send, changed } = sms.handOver(id, now);
      return { send, changed: [...stored, ...changed] };
    });
    answered(id);
    const wait = Math.min(MAX_WAIT, Number.isFinite(body.wait) ? body.wait : 0);
    guard(() => sharing?.look(id)); // what the phone has said can be the end of something, and a number for it can be due
    const wish = wishOf(id);
    if (events.length || send.length || wish.telegram !== undefined || !(wait > 0) || sharing?.isUrgent(id)) replyJson(res, { send, ...wish });
    else hold(id, res, wait);
    // What is stored is stored: an error in here must not turn into a 500.
    guard(() => {
      tell(); // first: an SMS can be the first news of its line
      changed.forEach(sms.tell);
    });
  }

  function hold(id, res, seconds) {
    if (res.closed) return; // gone while it was being handled: then 'close' has already been
    release(id); // the older one is answered with nothing
    const poll = { res, timer: setTimeout(() => guard(() => release(id)), seconds * 1000) };
    held.set(id, poll);
    // Not req: that one closes as soon as the body has been read.
    res.on('close', () => {
      if (held.get(id) !== poll) return;
      clearTimeout(poll.timer);
      held.delete(id);
      answered(id);
    });
  }

  // Answers the request that is being held, if there is one. It leaves the map first: a second answer would end the process.
  function release(id, status = 200, send = []) {
    const poll = held.get(id);
    if (!poll) return;
    held.delete(id);
    clearTimeout(poll.timer);
    answered(id);
    if (status === 200) replyJson(poll.res, { send, ...wishOf(id) });
    else reply(poll.res, status);
  }

  // There is something to send. If no request is being held it waits for the next one.
  function wake(id) {
    if (!held.has(id)) return;
    const { send, changed } = transaction(() => sms.handOver(id, Date.now()));
    if (send.length) release(id, 200, send);
    changed.forEach(sms.tell);
  }

  return {
    list, online, pair, sync, wake,
    tell: () => tell(),
    // The same for what sharing.js has to say.
    nudge: id => { if (held.has(id) && sharing.isUrgent(id)) release(id); },
    hasRoom: () => q.devices.all().length < config.limits.phones,
    // It is somebody else's from now on, and gets another token at this moment.
    leave: id => remove(id, 200, () => q.leave.run(id)),
    fromPage: {
      'device.code': [() => true, page => tellPage(page, { type: 'device.code', ...askCode() })],
      'device.remove': [m => typeof m.id === 'string', (page, { id }) => remove(id, 401)],
      'device.telegram': [m => typeof m.id === 'string' && typeof m.on === 'boolean', switchTelegram],
    },
    stop: () => [...held.keys()].forEach(id => release(id)),
  };
}
