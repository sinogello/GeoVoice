import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Limiter } from './limiter.js';
import { checkNumber, maskNumber } from './numbers.js';
import { send } from './pages.js';
import { iceServers } from './turn.js';

const HOUR = 3600_000;
const STATES = ['incoming', 'connecting', 'dialing', 'ringing', 'active', 'ended'];
// Only the phone can know the first two, and then they are true whatever anybody here has done in the meantime.
const FROM_FATE = ['missed', 'taken'];
const REASONS = [
  'local_hangup', 'remote_hangup', 'no_answer', 'not_connected', 'rtc_failed', 'phone_busy', 'phone_offline', 'phone_lost',
  'client_lost', 'bad_number', 'emergency_number', 'no_sim', 'call_in_progress', 'rate_limited', 'time_limit', 'error', 'rejected', ...FROM_FATE,
];
// After any other reason the phone offers a call that still rings again.
const BY_OWNER = ['rejected', 'local_hangup'];

// What each side may send, with the check that makes a message usable.
const isSim = sim => sim === undefined || Number.isSafeInteger(sim);
const hasMuted = m => typeof m.muted === 'boolean';
const hasSdp = m => typeof m.sdp === 'string';
const hasCandidate = m => typeof m.candidate === 'object';
const isRing = m => typeof m.callId === 'string' && /^[0-9a-f]{32}$/.test(m.callId) && typeof m.number === 'string' && isSim(m.sim ?? undefined);
const FROM_PAGE = {
  __proto__: null,
  ping: () => true,
  'call.start': m => (m.mode === 'sim' || m.mode === 'test') && ['undefined', 'boolean'].includes(typeof m.phoneMicMuted)
    && ['undefined', 'string'].includes(typeof m.phone) && isSim(m.sim),
  'call.answer': m => typeof m.callId === 'string',
  'call.silence': () => true,
  'call.hangup': () => true,
  'call.resume': () => true,
  'call.phoneMic': hasMuted,
  'rtc.offer': hasSdp,
  'rtc.ice': hasCandidate,
};
const FROM_PHONE = {
  __proto__: null,
  'phone.hello': () => true,
  'call.incoming': isRing,
  'call.missed': isRing,
  'call.state': m => STATES.includes(m.state),
  'call.phoneMic': hasMuted,
  'call.stats': m => Number.isFinite(m.upLevel) && Number.isFinite(m.downLevel),
  'rtc.answer': hasSdp,
  'rtc.ice': hasCandidate,
};

// What a phone says of itself is kept and goes into every `hello`, so only what is known gets in, and no more of it than makes sense: anything
// nested too deep for JSON.stringify would keep all pages of this user out.
const isText = value => typeof value === 'string';
const short = value => (isText(value) ? value.slice(0, 100) : value);
const simOf = sim => Object.fromEntries(['id', 'slot', 'label', 'number', 'country'].filter(key => isText(sim[key]) || Number.isFinite(sim[key])).map(key => [key, short(sim[key])]));
const MAX_SIMS = 10, MAX_CAN = 20;
const MAX_ROUTE = 100; // a browser has a dozen or two

// `extra(login)` returns what the other parts add to the hello of a page. `others` are the messages of a page that are for them,
// { type: [check, handle] }. `told`: { rings, missed, quiet, over, talks }, who wants to hear about calls: `rings` also when the number is known at
// last, `missed` before `quiet`, and seldom twice; it returns whether that has been stored. `over`: the end of any other call, also of one that
// has only rung, and of an attempt to answer that has failed, though the phone may offer that call again, with another id. All but `quiet` get
// { callId, number, sim, at, phone }, with the last phone.hello of that phone, and `over` { dir, activeAt, reason } as well. `talks`: inCall() may
// be another now.
export function createBridge(config, { pages, share, listen, tellPages }, extra, others, told) {
  const known = { ...FROM_PAGE, __proto__: null };
  for (const [type, [check]] of Object.entries(others)) known[type] = check;
  const placed = new Limiter({ max: 20, ms: HOUR }, { max: 100, ms: 24 * HOUR });
  const alarms = {};
  // By id, also those that have gone: { ws, own, info, last, goodbye, ring, rang, over, declined }. `own`: its token is for it alone. `info`
  // is the last phone.hello, null while the phone is offline, and `last` the same without that. `goodbye` is a hang-up the phone has not
  // confirmed; it is repeated when it connects again. `ring`: the call that rings on it, { callId, number, sim, at, since }, and `rang` the
  // one before. `over`: the last call that has ended here, and `declined` the last one that the owner did not want. The phone may not know
  // that yet.
  const phones = new Map();
  let call = null; // exactly what `hello` shows
  let owner = null; // the page that has the call
  let line = null; // the phone that has the call
  let route = []; // how to reach the page: its last rtc.offer, and its rtc.ice since
  let rings = false; // the others have been told that it rings,
  let hushed = false; // and the phone that it need not
  let onOver = null;

  const note = text => console.log(`通话 ${call.callId.slice(0, 8)} ${text}`);

  function arm(name, action) {
    clearTimeout(alarms[name]);
    alarms[name] = setTimeout(action, config.timers[name]);
  }

  const online = () => [...phones.values()].filter(phone => phone.info);

  const list = () => online().map(({ info }) => info)
    .sort((a, b) => ((a.model === b.model ? a.id < b.id : a.model < b.model) ? -1 : 1));

  // With more than one SIM in the phone nobody may guess: the call would come from the wrong number.
  // An older call program does not name them. Then Android decides, as it always has.
  function hasSim({ info }, sim) {
    const ids = info.sims.map(({ id }) => id).filter(Number.isSafeInteger);
    return sim === undefined ? ids.length < 2 : ids.includes(sim);
  }

  function begin(phone, fields) {
    call = {
      callId: randomUUID(), dir: 'out', state: 'connecting', mode: 'sim', number: '', phone: phone.info.id, sim: undefined, startedAt: Date.now(),
      activeAt: null, phoneMicMuted: false, by: null, ...fields,
    };
    line = phone;
    line.goodbye = null;
    const what = call.mode === 'test' ? '测试模式' : `号码 ${maskNumber(call.number) || '未知'}`;
    note(`${call.dir === 'in' ? '打进来' : '开始'}，手机 ${call.phone}，${what}`);
    if (call.state === 'connecting') arm('connecting', () => hangUp('rtc_failed'));
    arm('callLimit', () => hangUp('time_limit'));
  }

  function start(page, { number: input, mode, phone: id, sim, phoneMicMuted = false }) {
    const reject = reason => send(page, { type: 'call.rejected', reason });
    const { number, reason } = mode === 'sim' ? checkNumber(input) : { number: '' };
    if (reason) return reject(reason);
    if (call) return reject('call_in_progress');
    const [phone, another] = online().filter(({ info }) => id === undefined || info.id === id);
    if (!phone) return reject('phone_offline');
    if (another) return reject('no_sim'); // nor may anybody guess which phone
    if (mode === 'sim') {
      if (!hasSim(phone, sim)) return reject('no_sim');
      if (placed.wait()) return reject('rate_limited');
      placed.add();
    }
    begin(phone, { mode, number, sim, phoneMicMuted, by: 'page' });
    told.talks();
    owner = page;
    const { callId } = call;
    send(page, { type: 'call.accepted', callId, mode, iceServers: iceServers(config, callId, 'c') });
    send(line.ws, { type: 'call.start', callId, number, mode, sim, phoneMicMuted, iceServers: iceServers(config, callId, 'p') });
  }

  // ---- calls that come in

  // The one that has rung the longest becomes the current call as soon as there is none.
  function offer() {
    if (call) return;
    const [phone] = online().filter(({ ring }) => ring).sort((a, b) => a.ring.since - b.ring.since);
    if (!phone) return;
    const { callId, number, sim } = phone.ring;
    begin(phone, { callId, dir: 'in', state: 'incoming', number, sim, phoneMicMuted: true });
    tellPages({ type: 'call.incoming', call });
    rings = true;
    told.rings(about(phone, phone.ring));
  }

  const about = (phone, { callId, number, sim = null, at }) => ({ callId, number, sim, at, phone: phone.last });

  // It does not ring any more, or not for everybody.
  function quiet() {
    if (!rings) return;
    rings = false;
    told.quiet(call.callId);
  }

  // It rings on this phone. Also when that has come back, and when it knows the number at last.
  function ringing(phone, { callId, number, sim, at }) {
    if (callId === phone.over || callId === phone.goodbye?.callId) return;
    const same = phone.ring?.callId === callId;
    // A call program that has been started again gives the same call another id.
    if (!same && phone === line && call.state === 'incoming') finish('error', false);
    phone.ring = { callId, number: number.slice(0, 50), sim: sim ?? undefined, at, since: same ? phone.ring.since : performance.now() };
    if (phone !== line || callId !== call.callId) return offer();
    clearTimeout(alarms.report);
    // What it was told may have got lost with the connection.
    if (call.by) {
      arm('answer', () => hangUp('rtc_failed'));
      [answer(), ...route].forEach(m => send(line.ws, m));
    } else if (hushed) hush();
    if (phone.ring.number === call.number) return;
    call.number = phone.ring.number;
    tellPages({ type: 'call.incoming', call });
    if (rings) told.rings(about(phone, phone.ring));
  }

  const answer = () => ({ type: 'call.answer', callId: call.callId, iceServers: iceServers(config, call.callId, 'p') });

  // It was held up on its way, on a connection that the same page has given up since. That page has the call already.
  const outdated = page => owner && [...pages].indexOf(page) < [...pages].indexOf(owner);

  // A page that has the call says at once how to reach it. As long as it has not, it may have lost its connection before it knew of that,
  // and is the one that asks again.
  function take(page, callId) {
    const reject = (reason, to = page) => send(to, { type: 'call.rejected', callId, reason });
    if (callId !== call?.callId || call.dir !== 'in' || line.goodbye) return reject('missed');
    if (route.length || outdated(page)) return reject('call_in_progress');
    if (owner && owner !== page) reject('call_in_progress', owner);
    clearTimeout(alarms.clientWait);
    quiet();
    owner = page;
    call.by = 'page';
    told.talks();
    note('网页接听');
    arm('answer', () => hangUp('rtc_failed'));
    send(page, { type: 'call.accepted', callId, mode: call.mode, iceServers: iceServers(config, callId, 'c') });
    send(line.ws, answer());
    tellPages({ type: 'call.incoming', call });
  }

  // The owner is looking at the call, so the phone need not ring.
  function hush() {
    if (!onlyRings()) return;
    hushed = true;
    send(line.ws, { type: 'call.silence', callId: call.callId });
  }

  // Nobody has taken it. The phone repeats that until it hears that it is known here.
  function missed(phone, ring) {
    if (ring.callId === phone.declined || told.missed(about(phone, ring))) send(phone.ws, { type: 'call.noted', callId: ring.callId });
  }

  function stopsRinging(phone) {
    if (phone.ring) phone.rang = phone.ring;
    phone.ring = null;
  }

  // ---- the end

  // The call stays current until the phone confirms, also when the phone is away: it may still be on the line.
  function hangUp(reason) {
    // The first reason stays. But a call that has come in is offered again after some of them, so there the owner's word counts more.
    if (line.goodbye && !(call.dir === 'in' && BY_OWNER.includes(reason) && !BY_OWNER.includes(line.goodbye.reason))) return;
    line.goodbye = { type: 'call.hangup', callId: call.callId, reason };
    send(line.ws, line.goodbye);
    arm('hangup', () => {
      note('手机没有确认挂断');
      finish(reason);
    });
  }

  const onlyRings = () => call.state === 'incoming' && !call.by;

  // The phone is away for good, or back without the call. If it does still have it, it is told to hang up. One that only rings is
  // offered again, but nobody can say now whether it will, so it counts as missed.
  function lost() {
    const rang = onlyRings() && call.callId !== line.declined;
    if (rang) told.missed(about(line, line.ring));
    else hangUp('phone_lost');
    finish('phone_lost', !rang);
  }

  // `counts`: false if it goes on under another id, or has been told already.
  function finish(reason, counts = true) {
    note(`结束，${reason}`);
    quiet();
    const { callId, dir, mode, startedAt, activeAt } = call, ring = line.ring?.callId === callId ? line.ring : null;
    const declined = dir === 'in' && !activeAt && callId === line.declined && reason !== 'taken';
    const ended = { ...about(line, { ...call, at: ring?.at ?? startedAt }), dir, activeAt, reason: declined ? 'rejected' : reason };
    line.over = reason === 'phone_lost' ? null : callId;
    if (ring) stopsRinging(line);
    Object.values(alarms).forEach(clearTimeout);
    call = owner = line = null;
    told.talks();
    route = [];
    hushed = false;
    tellPages({ type: 'call.state', callId, state: 'ended', reason, activeAt: activeAt ?? undefined });
    if (counts && mode === 'sim') told.over(ended);
    if (onOver) onOver();
    else offer();
  }

  // The phone may repeat a state after reconnecting. It never goes back to an earlier one.
  function advance(state, reason) {
    if (STATES.indexOf(state) < STATES.indexOf(call.state)) return;
    if (state === 'ended') {
      const known = REASONS.includes(reason) ? reason : 'error';
      const why = FROM_FATE.includes(known) ? known : line.goodbye?.reason ?? known;
      line.goodbye = null;
      return finish(why);
    }
    if (state !== call.state) {
      note(state);
      clearTimeout(alarms.connecting);
      clearTimeout(alarms.answer);
      call.state = state;
      if (state === 'active') call.activeAt = Date.now();
    }
    tellPages({ type: 'call.state', callId: call.callId, state, activeAt: call.activeAt ?? undefined });
  }

  // ---- messages

  function setInfo(phone, info) {
    if (isDeepStrictEqual(info, phone.info)) return;
    phone.info = info;
    phone.last = info ?? phone.last;
    tellPages({ type: 'phones', phones: list() });
  }

  function fromPage(page, m) {
    if (m.type === 'ping') return send(page, { type: 'pong' });
    if (m.type === 'call.start') return start(page, m);
    if (m.type === 'call.answer') return take(page, m.callId);
    if (!call || m.callId !== call.callId) return;
    switch (m.type) {
      case 'call.silence':
        return hush();
      case 'call.hangup': { // from any page that is logged in: ending a call is always safe
        const gaveUp = typeof m.error === 'string' && /^\w{1,40}$/.test(m.error); // not what the owner wants, so what rings goes on ringing
        if (gaveUp) note(`网页放弃了：${m.error}`);
        else line.declined = call.callId;
        return hangUp(gaveUp && call.state === 'incoming' ? 'rtc_failed' : onlyRings() ? 'rejected' : 'local_hangup');
      }
      case 'call.resume':
        if (call.by !== 'page' || outdated(page)) return;
        owner = page;
        clearTimeout(alarms.clientWait);
        return note('网页接回了通话');
      case 'call.phoneMic':
      case 'rtc.offer':
      case 'rtc.ice':
        if (page !== owner) return;
        if (m.type === 'rtc.offer') route = [m];
        if (m.type === 'rtc.ice' && route.length <= MAX_ROUTE) route.push(m);
        send(line.ws, m);
    }
  }

  function fromPhone(phone, id, m) {
    if (m.type === 'phone.hello') {
      const { model, version, sims, busy, can } = m;
      return setInfo(phone, {
        id, model: isText(model) ? short(model) : '', version: isText(version) ? short(version) : '',
        sims: Array.isArray(sims) ? sims.filter(Boolean).slice(0, MAX_SIMS).map(simOf) : [],
        busy: busy === true, can: Array.isArray(can) ? can.filter(isText).slice(0, MAX_CAN).map(short) : [], own: phone.own,
      });
    }
    if (m.type === 'call.incoming') return ringing(phone, m);
    if (m.type === 'call.missed') return missed(phone, { ...m, number: m.number.slice(0, 50) });
    if (m.type === 'call.state' && m.state === 'ended' && m.callId !== call?.callId) {
      // It has waited for its turn, or the phone was away when it ended. That it was missed comes as a message of its own.
      const ring = [phone.ring, phone.rang].find(one => one?.callId === m.callId);
      if (ring && ['taken', 'rejected'].includes(m.reason)) told.over({ ...about(phone, ring), dir: 'in', activeAt: null, reason: m.reason });
      if (ring && ring === phone.ring) stopsRinging(phone);
    }
    if (phone !== line || m.callId !== call.callId) {
      if (m.type !== 'call.state') return;
      // A call that nobody here knows any more. Without this it would go on until its voice connection fails.
      if (m.state !== 'ended') send(phone.ws, { type: 'call.hangup', callId: m.callId, reason: 'error' });
      else if (m.callId === phone.goodbye?.callId) phone.goodbye = null; // confirmed late
      return;
    }
    clearTimeout(alarms.report);
    switch (m.type) {
      case 'call.state':
        // It can have been on while the phone was away. The clock of the phone may be wrong.
        if (m.state === 'ended' && Number.isSafeInteger(m.activeAt)) call.activeAt ??= Math.min(Math.max(m.activeAt, call.startedAt), Date.now());
        return advance(m.state, m.reason);
      case 'call.phoneMic':
        call.phoneMicMuted = m.muted;
        return tellPages(m);
      case 'call.stats':
        return tellPages(m);
      case 'rtc.answer':
      case 'rtc.ice':
        return send(owner, m);
    }
  }

  function gone(page) {
    pages.delete(page);
    if (page !== owner) return;
    owner = null;
    note('网页断线，等它回来');
    arm('clientWait', () => hangUp('client_lost'));
  }

  function away(phone, id) {
    console.log(`手机 ${id} 断线`);
    phone.ws = null;
    setInfo(phone, null);
    if (phone !== line) {
      stopsRinging(phone); // it comes again if it still rings then
      return;
    }
    clearTimeout(alarms.connecting);
    clearTimeout(alarms.report);
    arm('phoneWait', lost);
  }

  return {
    // From the moment a page has started or taken one until it is over.
    inCall: () => call?.by === 'page',

    addPage(ws, login) {
      if (share.isUsedUp()) return ws.terminate();
      pages.add(ws);
      if (pages.size > config.limits.pages) {
        const oldest = [...pages].find(page => page !== owner);
        gone(oldest);
        oldest.close(4000, 'too many');
      }
      share.use(() => send(ws, { type: 'hello', phones: list(), call, ...extra(login) }));
      listen(ws, '网页', known, m => {
        if (!pages.has(ws)) return;
        if (others[m.type]) others[m.type][1](ws, m);
        else fromPage(ws, m);
      });
      ws.on('close', () => gone(ws));
    },

    // Its login has ended. Nobody waits for it to come back, and nothing it still says counts.
    cut(ws) {
      const hadCall = ws === owner;
      gone(ws);
      if (hadCall) hangUp('client_lost');
      ws.terminate();
    },

    // The token of this phone has ended.
    drop(id) {
      const phone = phones.get(id), ws = phone?.ws;
      if (!ws) return;
      if (phone === line) hangUp('error');
      away(phone, id);
      ws.close(4001, 'removed');
    },

    addPhone(ws, id, own = false) {
      if (!phones.has(id)) phones.set(id, { ws: null, own, info: null, last: null, goodbye: null, ring: null, rang: null, over: null, declined: null });
      const phone = phones.get(id);
      phone.own = own;
      console.log(`手机 ${id} ${phone.ws ? '重新连接，换掉旧连接' : '已连接'}`);
      phone.ws?.close(4000, 'replaced');
      phone.ws = ws;
      if (phone.goodbye) send(ws, phone.goodbye);
      if (phone !== line) phone.goodbye = null;
      else {
        clearTimeout(alarms.report); // that was for the connection before
        arm('phoneWait', lost); // for its hello, which takes a while if the phone is slow just then
        if (call.state === 'connecting' && !phone.goodbye) arm('connecting', () => hangUp('rtc_failed'));
      }
      let greeted = false;
      listen(ws, '手机', FROM_PHONE, m => {
        if (ws !== phone.ws) return;
        fromPhone(phone, id, m);
        if (greeted || m.type !== 'phone.hello') return;
        greeted = true;
        if (phone !== line) return;
        clearTimeout(alarms.phoneWait);
        if (!phone.goodbye) arm('report', lost); // the call it has comes right behind the hello
      });
      ws.on('close', () => {
        if (ws === phone.ws) away(phone, id);
      });
    },

    async stop() {
      if (call && !onlyRings()) {
        const over = new Promise(resolve => { onOver = resolve; });
        hangUp('error');
        await over;
      }
      Object.values(alarms).forEach(clearTimeout); // those of a call that only rings
      for (const page of pages) page.close(1001);
      for (const phone of phones.values()) {
        phone.ws?.close(1001);
        phone.ws = null; // what it still says is not heard any more
      }
    },
  };
}
