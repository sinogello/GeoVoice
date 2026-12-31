// The SMS: what the phones report, what a page asks for, and the way of an outgoing one.
import { guard } from './http.js';
import { checkNumber, destination, isShort, smsParts, threadKey } from './numbers.js';
import { send as tellPage } from './pages.js';
import { RANK } from './store.js';

const ID = /^[\w-]{16,64}$/;
const PAGE = 50;
const MAX_TEXT = 1000;
const MAX_ANSWER = 250_000; // characters of all the SMS in one answer: ordinary ones never come near it, but anybody can send very long ones
const MAX_REFUSED = 1000;
const Y2020 = Date.UTC(2020);
const UNKNOWN = '未知';

// Without what SQLite does not give back as it was: a repeated SMS is recognised by its text.
const clean = value => value.replaceAll('\0', '').toWellFormed();
const text = (value, max) => (typeof value === 'string' ? clean(value.slice(0, max)) : '');
// Some senders put in what means nothing in an SMS, and a page shows it as a box or a gap: U+0001 at the start, for example.
const tidy = value => value.replace(/\n\r|\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').replace(/^[\s\p{Cf}]+/u, '').trimEnd();
const show = ({ deleted, ...message }) => message;

// `phone`: { online(device), wake(device), received(message) }. `wake` is called when there is something to send for that phone,
// `received` when an SMS has come in.
export function createSms(config, store, { tellPages }, phone) {
  const { q, transaction, wipe } = store;
  const { unfetched, expiry, tooOld } = config.timers;
  const refused = new Map(); // id -> reason
  let stored = null; // how much room all of them take up: counted once, and from then on added to
  let countedAt = 0;

  function isFull() {
    const { stored: max } = config.limits, now = performance.now();
    if (stored === null || (stored > max && now - countedAt > config.timers.recount)) { // the owner may have deleted some
      stored = q.stored.get().n;
      countedAt = now;
      if (stored > max) console.log(`用户 ${store.user} 的短信占满了，不再收新的`);
    }
    return stored > max;
  }

  function keep(message) {
    if (message) stored += q.size.get(message.seq).n;
    return message;
  }

  // Whether what a phone reports can be stored. What is here already needs no room, and neither does what has become of an SMS.
  const isNew = event => event?.type === 'sms.received' && isId(event) && !q.message.get(event.id);
  const hasRoom = events => !events.some(isNew) || !isFull();

  // Always everything as it is now, never "one more": a page that counts for itself is wrong after the first message it has missed.
  const news = fields => ({ type: 'sms', ...store.count(), ...fields });
  const thread = key => ({ key, last: q.last.get(key) ?? null, lastIn: q.lastIn.get(key).seq });
  const about = message => news({ thread: thread(message.thread), messages: [show(message)] });

  function tell(message) {
    if (!message.deleted) tellPages(about(message));
    if (message.dir === 'in') guard(() => phone.received(message)); // one that was known already does not get here
  }

  // ---- from a phone. All of this runs inside the transaction of one sync.

  // Nothing here may refuse an SMS because a field is odd.
  function received(device, event, now) {
    const sub = Number.isSafeInteger(event.sub) && event.sub >= 0 ? event.sub : null;
    if (sub !== null) q.meet.run(config.limits.lines, device, sub, Number.isSafeInteger(event.slot) ? event.slot : -1);
    const line = sub === null ? null : q.lineOf.get(device, sub);
    const from = text(event.from, 100).trim() || UNKNOWN;
    const time = value => (Number.isSafeInteger(value) && value > Y2020 && value < now + 60_000 ? value : null); // a clock can be wrong
    return keep(q.receive.get(event.id, device, line?.id ?? null, threadKey(from, line?.country ?? '') || UNKNOWN, from, tidy(text(event.text, 40_000)), time(event.at) ?? now, time(event.sentAt), now));
  }

  // Any report ends the offering, also one with a state that only a newer app knows.
  function reported(device, { id, state, error }) {
    const message = q.message.get(id);
    if (message?.dir !== 'out' || message.device !== device) return null;
    const next = Object.hasOwn(RANK, state) && state !== 'queued' ? state : 'accepted';
    return RANK[next] > RANK[message.state] ? q.settle.get(next, text(error, 100), message.seq) : null;
  }

  const EVENTS = { __proto__: null, 'sms.received': received, 'sms.status': reported };

  // Stores what a phone reports and returns what has changed. What cannot be used is only logged, or the phone would send it for ever.
  function take(device, events, now) {
    return events.map(event => {
      const type = typeof event?.type === 'string' ? event.type : '';
      if (EVENTS[type] && typeof event.id === 'string' && ID.test(event.id)) return EVENTS[type](device, event, now);
      console.log(`忽略了手机报告的一件事 ${/^[\w.]{1,30}$/.test(type) ? type : ''}`);
      return null;
    }).filter(Boolean);
  }

  // What the phone has to send. From here on nobody but the phone can say what becomes of it.
  function handOver(device, now) {
    const changed = q.late.all(now, unfetched);
    const send = q.pending.all(device).map(({ seq, storedAt, handedAt, ...sms }) => {
      if (handedAt === null) changed.push(q.hand.get(now, seq));
      return { ...sms, expired: Math.abs(now - storedAt) > expiry }; // after a jump of the clock nobody knows how old it is
    });
    return { send, changed };
  }

  // The phone will not report on these any more. `removed`: it does not come back at all; else what it never got can still go out.
  function giveUp(device, removed) {
    return q.open.all(device).flatMap(({ seq, handedAt }) => {
      if (handedAt !== null) return q.settle.get('unknown', removed ? 'removed' : 'paired_again', seq);
      return removed ? q.settle.get('failed', 'removed', seq) : [];
    });
  }

  function sweep() {
    transaction(() => q.late.all(Date.now(), unfetched)).forEach(tell);
  }

  // ---- from a page

  function send(page, { id, line: lineId, to, text: typed, age }) {
    const content = clean(typed);
    const refuse = reason => {
      refused.set(id, reason);
      if (refused.size > MAX_REFUSED) refused.delete(refused.keys().next().value); // the oldest one
      tellPage(page, { type: 'sms.rejected', id, reason });
    };
    // First of all: a request that is repeated must never hear "not sent" about an SMS that is on its way.
    const known = q.message.get(id);
    if (known) {
      if (known.deleted) return tellPage(page, news({ deleted: { id } }));
      const same = known.dir === 'out' && known.line === lineId && known.text === content;
      return same ? tellPage(page, about(known)) : refuse('id_used');
    }
    // The page has said "not sent". A copy that comes later, over a socket it has given up, must not go out after all.
    if (refused.has(id)) return refuse(refused.get(id));
    if (!(age >= 0 && age <= tooOld)) return refuse('too_old');
    const { number, reason } = checkNumber(to);
    if (reason) return refuse(reason);
    if (!content.trim() || content.length > MAX_TEXT) return refuse('bad_text');
    const line = q.line.get(lineId);
    if (!line) return refuse('no_line');
    if (!line.canSend) return refuse('cannot_send');
    if (isShort(number, line.country)) return refuse('short_number');
    const address = destination(number, line.country);
    if (!address) return refuse('wrong_line');
    if (!phone.online(line.device)) return refuse('phone_offline');
    const now = Date.now(), parts = smsParts(content), spent = store.spent(now);
    if (spent.hour + parts > config.limits.smsHour || spent.day + parts > config.limits.smsDay || isFull()) return refuse('rate_limited');
    const message = transaction(() => keep(q.queue.get(id, line.device, line.id, threadKey(address, line.country), address, content, now, now, parts)));
    if (!message) return refuse('id_used'); // by another user
    console.log(`短信 ${id.slice(0, 8)} 排队，${parts} 条`);
    tell(message);
    phone.wake(line.device);
  }

  // The list shows the last SMS of every thread, so whoever has it on screen has seen them all. A thread only shows its own.
  function seen(page, { seq, thread: key }) {
    const changes = transaction(() => {
      if (key === undefined) return q.look.run(seq, seq).changes;
      const read = q.read.run(key, seq).changes;
      if (read && !store.count().unread) q.look.run(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      return read;
    });
    if (changes) tellPages(news());
  }

  // One that is still on its way stays: without it nobody would hear what became of it.
  function erase(page, { id, thread: key, upTo }) {
    if (id === undefined) {
      wipe(() => q.erase.run(key, upTo));
      return tellPages(news({ thread: thread(key), deleted: { thread: key, upTo }, messages: q.kept.all(key, upTo) }));
    }
    const message = q.message.get(id);
    if (!message || message.deleted) return tellPage(page, news({ deleted: { id } }));
    if (wipe(() => q.eraseOne.run(id)).changes) tellPages(news({ thread: thread(message.thread), deleted: { id } }));
    else tellPage(page, about(message));
  }

  // How many of these go into one answer: at least one. The page asks for the next.
  function fitting(texts) {
    let sum = 0;
    const end = texts.findIndex(({ length }, n) => n === PAGE || ((sum += length) > MAX_ANSWER && n > 0));
    return end < 0 ? texts.length : end;
  }

  function threads(page, { before }) {
    const all = q.threads.all(before ?? Number.MAX_SAFE_INTEGER, PAGE + 1).map(({ key }) => thread(key)), n = fitting(all.map(({ last }) => last.text));
    tellPage(page, { type: 'sms.threads', before, threads: all.slice(0, n), more: all.length > n });
  }

  function messages(page, { thread: key, before }) {
    const all = q.page.all(key, before ?? Number.MAX_SAFE_INTEGER, PAGE + 1), n = fitting(all.map(message => message.text));
    tellPage(page, { type: 'sms.messages', thread: key, before, messages: all.slice(0, n), more: all.length > n });
  }

  const isId = m => typeof m.id === 'string' && ID.test(m.id);
  const hasBefore = m => m.before === undefined || Number.isSafeInteger(m.before);
  return {
    hasRoom, take, handOver, giveUp, sweep, tell,
    // What a page may send, each type with the check that makes a message usable.
    fromPage: {
      'sms.send': [m => isId(m) && Number.isSafeInteger(m.line) && typeof m.to === 'string' && typeof m.text === 'string', send],
      'sms.seen': [m => Number.isSafeInteger(m.seq) && ['undefined', 'string'].includes(typeof m.thread), seen],
      'sms.delete': [m => (m.id === undefined ? typeof m.thread === 'string' && Number.isSafeInteger(m.upTo) : isId(m)), erase],
      'sms.threads': [hasBefore, threads],
      'sms.messages': [m => typeof m.thread === 'string' && hasBefore(m), messages],
    },
  };
}
