// Sharing mobile data, for one user: the clients that go online through their phones, what those may use, and the numbers that wake a phone. See "Sharing mobile data"
// in PROTOCOL.md, also for why there are numbers. In phones.js `share` is the limit of work, so this is `sharing` there.
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { sha256 } from './auth.js';
import { guard } from './http.js';
import { Limiter } from './limiter.js';
import { isName, tidy } from './logins.js';
import { send as tellPage } from './pages.js';

const STATES = ['idle', 'starting', 'ready', 'failed'], ENDS = ['going', 'done', 'failed'];
const LEAST = 10e6, MOST = 1e15; // bytes, for a limit
const FAR = 1e14; // milliseconds: no phone has got such a number, whatever it says. The relay says the numbers as well, so they have to stay below MOST
const FIRST = '3.3'; // of the app: the first one that can share
const { compare } = new Intl.Collator('en', { numeric: true }); // 3.10 is newer than 3.9

// What a phone or the relay says is checked with these, see relaylink.js as well.
export const isCount = value => Number.isSafeInteger(value) && value >= 0 && value <= MOST;
export const isWord = value => typeof value === 'string' && /^[a-z_]{1,30}$/.test(value);
export const isAddress = value => value === '' || (typeof value === 'string' && value.length <= 45 && isIP(value) > 0);
const whole = (value, other) => (Number.isSafeInteger(value) ? value : other);
const isLimit = value => value === undefined || (isCount(value) && value >= LEAST);
const hasDevice = m => typeof m.device === 'string';
// With `failed` an app says why, in a word.
const whyOf = ({ state, why }) => (state === 'failed' && isWord(why) ? why : null);
// What an app says of the last choice of a SIM. Undefined: it is older than 3.5, and cannot choose one.
const cleanChosen = chosen => (chosen !== null && typeof chosen === 'object'
  ? { id: whole(chosen.id, 0), state: ENDS.includes(chosen.state) ? chosen.state : 'going', why: whyOf(chosen) } : undefined);

// `relay`: see relaylink.js. `phones`: { online(id), tell(), nudge(id) }, of phones.js.
export function createSharing(config, store, relay, phones) {
  const { q, transaction } = store;
  const { shareGap, shareTest, shareNews, simChoice, simQuiet } = config.timers;
  // By id: what is stored of a phone, see q.sharing, and what is only known here. `said`: what it has last said, null if it has not been here since the start.
  // `key`: of the last number, null if that is from before the start. `next`: when there may be another one. `over`: a client waits, see `wanted` in PROTOCOL.md;
  // undefined: none does. `tests`: { page, open, timer }, of the pages that wait for what comes of one, `open` is the number that it is about. `failed`, `wifi`
  // and `via` are for the page. `shown`: the last new client that the phone has been woken for. `choice`: { id, line, sub, state, why, at }, the SIM that
  // a page has chosen last, or null.
  const known = new Map();
  // The rules for the numbers already make it six times a minute at most that a phone is woken. This is for an app that does not do what it is told: it would ask
  // again at once, over and over, and after 20 answers in a minute it keeps quiet, with the SMS as well.
  const brake = new Limiter({ max: 6, ms: 6 * shareGap, perKey: true });
  let today = null, news = null;

  const { protocol, hostname, port } = new URL(config.origin);
  const offer = { host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || (protocol === 'https:' ? 443 : 80) }; // brackets: around an IPv6 address

  // Undefined if there is no such phone, or if it has been removed.
  function find(id) {
    const stored = q.sharing.get(id);
    if (!stored) return undefined;
    // Null is only for an app that is too old. A newer one has just not been here since this server first offered sharing, and till then nobody can switch it on there.
    if (stored.on === null && compare(stored.version, FIRST) >= 0) stored.on = 0;
    if (!known.has(id)) {
      const pause = Math.min(shareGap, Math.max(0, stored.open + shareGap - Date.now())); // the last number can be from just before the start
      known.set(id, { said: null, key: null, next: performance.now() + pause, over: undefined, tests: [], failed: null, wifi: '', via: null, shown: 0, choice: null, timers: {} });
    }
    return Object.assign(known.get(id), stored);
  }

  const left = ({ day, usedDay, month, usedMonth }) => Math.max(0, Math.min(day - usedDay, month - usedMonth));
  const isOnline = id => phones.online(id) || (relay.isNew() ? null : false);

  // What keeps a phone from sharing, whatever it says. `no_relay` is no fault of the phone.
  function obstacle(phone) {
    if (phone.on === null) return 'old';
    if (!phone.on) return 'off';
    if (phone.paused) return 'paused';
    if (!left(phone)) return 'used_up';
    if (isOnline(phone.id) === false) return 'offline';
    return relay.isAway() ? 'no_relay' : null;
  }

  // As long as it has not said the last number, its state is about an earlier one.
  const isBehind = ({ said, open }) => said !== null && said.opened < open;

  // ---- for the page, and for the relay

  function show(id) {
    const phone = find(id);
    if (!phone) return null;
    const { on, paused, day, month, usedDay, usedMonth, failed, wifi, via, said, choice } = phone;
    const { roaming, state, why, address, sim, udp } = said ?? { roaming: false, state: 'unknown', why: null, address: '', sim: null, udp: null };
    return {
      on: on === null ? null : on === 1, roaming, paused: paused === 1, ...(relay.isAway() ? { state: 'failed', why: 'no_relay' } : { state, why }), address, wifi, via, sim, udp, day, month, usedDay, usedMonth, failed,
      clients: q.clients.all(id), chooses: !!said?.chosen, choice: choice && { line: choice.line, state: choice.state, why: choice.why, at: choice.at },
    };
  }

  const list = () => q.shared.all().map(({ id }) => {
    const phone = find(id), { hash: key, open, seq, said } = phone;
    const { state, why } = isBehind(phone) ? { state: 'starting', why: null } : said ?? { state: 'unknown', why: null };
    return { id, key, open, state, why, online: isOnline(id), udp: said ? said.udp : null, left: left(phone), seq, clients: q.hashes.all(id) };
  });

  // ---- waking a phone

  // For its answer. An app older than 3.3 gets nothing.
  function wish(id) {
    const phone = find(id);
    if (!phone || phone.on === null) return {};
    const { said, key, open, over, tests, choice } = phone;
    const isWanted = over !== undefined || tests.length > 0;
    const added = said ? q.added.all(id, said.told) : [];
    return { share: {
      ...(isWanted && key && isBehind(phone) && relay.isUp() && !obstacle(phone) && { open, key }),
      ...(added.length && { added }),
      ...(choice?.state === 'going' && said?.chosen?.id !== choice.id && { choose: { id: choice.id, sub: choice.sub } }),
    } };
  }

  // Whether its request has to be answered at once, because of something that it has not heard yet. Only asked if it can be: a yes counts as an answer.
  function isUrgent(id) {
    const { open, added, choose } = wish(id).share ?? {}, phone = known.get(id);
    const last = added?.at(-1).id ?? 0;
    if (!open && !choose && !(last > phone?.shown)) return false;
    const wait = brake.wait(id);
    if (wait) {
      again(id, 'answer', wait);
      return false;
    }
    brake.add(id);
    phone.shown = Math.max(phone.shown, last);
    return true;
  }

  function again(id, what, ms) {
    const { timers } = known.get(id);
    clearTimeout(timers[what]);
    timers[what] = setTimeout(() => guard(() => wake(id)), ms);
  }

  // Ends the tests that are over, and makes a number if somebody wants one, or looks again when there may be another one.
  function look(id) {
    const phone = find(id);
    if (!phone) return;
    for (const test of phone.tests) {
      const why = result(phone, test);
      if (why !== undefined) end(phone, test, why);
    }
    const { over, open, key, tests, next } = phone;
    const isLost = isBehind(phone) && !key; // made before the start, and its key went with the memory
    const isWanted = tests.some(test => !test.open) || (over !== undefined && ((over !== null && over >= open) || isLost));
    if (!isWanted || obstacle(phone)) return;
    const wait = next - performance.now();
    if (wait > 0) again(id, 'number', wait);
    else makeNumber(phone);
  }

  // The time, but always higher than the last one. The phone can have got a higher one from another server, and would ignore this one then.
  function makeNumber(phone) {
    const opened = Math.min(phone.said?.opened ?? 0, FAR), key = randomBytes(32).toString('base64url');
    const open = Math.max(Date.now(), phone.open + 1, opened + 1);
    transaction(() => q.number.run(open, sha256(key).toString('hex'), phone.id));
    phone.key = key;
    phone.next = performance.now() + shareGap;
    for (const test of phone.tests) test.open ??= open;
    relay.changed(); // before the phone hears of it
  }

  function wake(id) {
    look(id);
    phones.nudge(id);
  }

  // ---- a test: the page wants to know whether the phone wakes up and has a way

  // Null if it has worked, undefined as long as nobody can say.
  function result(phone, { open }) {
    const why = obstacle(phone), { said } = phone;
    if (why) return why;
    if (!open || !(said?.opened >= open)) return undefined;
    return { ready: null, failed: said.why ?? 'no_answer' }[said.state];
  }

  function end(phone, test, why) {
    clearTimeout(test.timer);
    phone.tests = phone.tests.filter(other => other !== test);
    const { id, said, wifi, via } = phone;
    tellPage(test.page, { type: 'share.tested', device: id, why, address: said?.address ?? '', wifi, via });
  }

  function test(page, { device: id }) {
    const phone = find(id);
    if (!phone) return tellPage(page, { type: 'share.tested', device: id, why: 'offline', address: '', wifi: '', via: null });
    const test = { page, open: null, timer: setTimeout(() => guard(() => end(phone, test, 'no_answer')), shareTest) };
    phone.tests.push(test);
    wake(id);
  }

  // ---- which SIM of the phone the mobile data goes through

  function choose(page, { device: id, line }) {
    const phone = find(id);
    if (!phone || phone.choice?.state === 'going') return;
    const { on, said } = phone, sim = q.line.get(line);
    const why = on === null || (said && !said.chosen) ? 'old' : !on ? 'off' : sim?.device !== id ? 'no_sim' : !said || !phones.online(id) ? 'offline' : null;
    const last = Math.max(phone.choice?.id ?? 0, Math.min(said?.chosen?.id ?? 0, FAR)); // as with a number: it can have a higher one from another server
    phone.choice = { id: Math.max(Date.now(), last + 1), line, sub: sim?.sub, state: 'going', why: null, at: Date.now() };
    if (why) ended(phone, 'failed', why);
    else {
      phone.timers.choice = setTimeout(() => guard(() => {
        ended(phone, 'failed', 'no_answer');
        phones.tell();
      }), simChoice);
      phones.nudge(id);
    }
    phones.tell();
  }

  function ended({ choice, timers }, state, why) {
    clearTimeout(timers.choice);
    Object.assign(choice, { state, why, at: Date.now() });
  }

  // A phone says it with every request, and it counts even if nobody has waited for it any more. That it has begun is no news: a page says so from the start.
  // One that is back and still says an older number has not taken this one, and is not told of it any more: then nothing has been changed.
  function hear(phone, { id, state, why }) {
    const { choice } = phone;
    if (choice?.id === id && state !== 'going' && (choice.state !== state || choice.why !== why)) ended(phone, state, why);
    else if (choice?.why === 'no_answer' && id < choice.id) phone.choice = null;
  }

  // Everything that is open breaks off then, and has to connect again. That says nothing about the new SIM.
  const isChoosing = ({ choice }) => choice?.state === 'going' || Date.now() - choice?.at < simQuiet;

  // ---- the rest of what a page may do

  function add(page, { device: id, name }) {
    const reject = reason => tellPage(page, { type: 'share.rejected', device: id, reason });
    const phone = find(id);
    if (!phone) return reject('gone');
    if (phone.on === null) return reject('old');
    if (q.hashes.all(id).length >= config.limits.shareClients) return reject('full');
    const secret = randomBytes(32).toString('base64url');
    const sent = createHash('sha224').update(secret).digest('hex'); // by the client, in place of its secret: that is Trojan
    const client = transaction(() => q.addClient.get(id, tidy(name), sha256(sent).toString('hex'), Date.now()));
    phones.tell();
    tellPage(page, { type: 'share.added', device: id, id: client.id, name: tidy(name), secret });
    wake(id);
  }

  function remove(page, { id }) {
    const phone = known.get(transaction(() => q.removeClient.get(id))?.device);
    if (phone?.failed?.client === id) phone.failed = null; // nobody could say who that was
    phones.tell();
  }

  function set(page, { device: id, paused, day, month }) {
    transaction(() => q.setSharing.run(paused === undefined ? null : Number(paused), day ?? null, month ?? null, id));
    phones.tell();
    wake(id);
  }

  // ---- from the relay

  // The page need not hear of each site that has failed.
  function soon() {
    news ??= setTimeout(() => {
      news = null;
      guard(phones.tell);
    }, shareNews);
  }

  return {
    offer, show, list, wish, isUrgent, look,
    tellRelay: relay.changed,

    // What the app says of it with each request, `share` in PROTOCOL.md. Inside the transaction of that request.
    heard(id, share) {
      const isThere = share !== null && typeof share === 'object';
      q.shares.run(isThere ? Number(share.on === true) : null, id);
      const phone = find(id), before = phone.said?.opened;
      phone.said = isThere ? {
        roaming: share.roaming === true, state: STATES.includes(share.state) ? share.state : 'idle', why: whyOf(share),
        opened: whole(share.opened, 0), told: whole(share.told, 0), address: isAddress(share.address) ? share.address : '', sim: whole(share.sim, null), udp: share.udp === true,
        chosen: cleanChosen(share.chosen),
      } : null;
      if (phone.said?.chosen) hear(phone, phone.said.chosen);
      // Paired anew. With the last number it would begin again at the session <number>.0, and the relay may already have had a higher one.
      if (phone.said?.opened < before) phone.key = null;
    },

    // The phone has been removed.
    forget(id) {
      const phone = known.get(id);
      if (!phone) return;
      known.delete(id);
      phone.tests.forEach(test => end(phone, test, 'offline'));
      Object.values(phone.timers).forEach(clearTimeout);
    },

    // For which phones a client waits, by id, and the number that the next one has to be higher than.
    wanted(all) {
      for (const id of new Set([...known.keys(), ...all.keys()])) {
        const phone = find(id);
        if (!phone) continue;
        phone.over = all.get(id);
        wake(id);
      }
    },

    // Throws if it cannot be stored. Then it comes again, and a report that is here already does as well.
    usage({ phone: id, seq, clients }) {
      if (!(seq > find(id)?.seq)) return;
      transaction(() => {
        for (const { id: client, down, up, twice } of clients) {
          if (q.use.run(id, client, down, up, twice).changes) q.usedNow.run(Date.now(), client, id);
        }
        q.reported.run(seq, id);
      });
      guard(() => look(id)); // it can be used up now
      soon();
    },

    failed({ phone: id, client, why }) {
      const phone = find(id);
      if (!phone || isChoosing(phone) || !q.hashes.all(id).some(one => one.id === client)) return;
      phone.failed = { client, why, at: Date.now() };
      soon();
    },

    from({ phone: id, address, via }) {
      const phone = find(id);
      if (!phone) return;
      Object.assign(phone, { wifi: address, via });
      soon();
    },

    // The relay has been gone for a while, or it is back.
    relayAway() {
      phones.tell();
      if (relay.isAway()) known.forEach((_, id) => look(id)); // no test has to wait any longer
    },

    // Called every few seconds, so that it is also right when the clock has been changed: a new day has begun, and what was used up is not any more.
    sweep() {
      const { day } = q.today.get();
      if (day === today) return;
      today = day;
      transaction(() => q.forgetUsage.run());
      phones.tell();
    },

    fromPage: {
      'share.add': [m => hasDevice(m) && isName(m), add],
      'share.remove': [m => Number.isSafeInteger(m.id), remove],
      'share.set': [m => hasDevice(m) && ['undefined', 'boolean'].includes(typeof m.paused) && isLimit(m.day) && isLimit(m.month), set],
      'share.test': [hasDevice, test],
      'share.choose': [m => hasDevice(m) && Number.isSafeInteger(m.line), choose],
    },

    stop() {
      clearTimeout(news);
      for (const { timers, tests } of known.values()) [...Object.values(timers), ...tests.map(({ timer }) => timer)].forEach(clearTimeout);
    },
  };
}
