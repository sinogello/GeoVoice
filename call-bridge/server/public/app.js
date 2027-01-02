import { LOCAL, busyText, ticketText, micText, nameOf, offlineText, reasonText, stateText, theirEnd, theirText } from './text.js';
import { Signal } from './signal.js';
import { TONE_KEYS, Voice } from './voice.js';
import { VALID, clean, lineName, pretty } from './number.js';
import * as views from './views.js';
import * as calls from './calls.js';
import { inApp, obey, tell } from './host.js';
import * as key from './key.js';

const $ = id => document.getElementById(id);
const put = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const { show } = views;
const LIMIT = { asking: 10, connecting: 25, ending: 5 };   // seconds the page waits for a step
const LONG_LOST = 2000;   // a shorter loss of the server is not worth a word
const ANSWER = 8000;      // the server answers at once, or as soon as a phone has hung up, so this long means that nothing gets there
const canTalk = typeof RTCPeerConnection === 'function';   // extensions against "WebRTC leaks" take it away

let phones = null;     // the phones for calls that are connected, as the server last said; null before its first word
let call = null;       // the call on screen
let other = null;      // a call the server has that is not on this screen. `hint`: what stands in the way of taking it, or of another one
let leftover = null;   // a call this page left without hearing that it ended
let sought = false;    // a notification has led here, and the call it was about is not found yet
let declined = '';     // the call the owner has declined in the Mac app's panel while the server could not be reached
let wakeLock = null;
let hiddenAt = 0;
let lostAt = 0;        // since when the server cannot be reached
let lastEnd = '';      // how the last call ended, or why there was none, for the screens beside the calls
let lastNumber = '';   // the one dialled last. It stays in its field
let build = '';        // the files this page was made from, and newer ones the server has
let newBuild = '';
const early = [];      // messages that came before the SMS part was loaded
let sms = { receive: m => early.push(m), writing: () => true };
let smsMissing = false;
let unanswered = 0;    // the timer of what the server still has to answer, see request()

const signal = new Signal({ message: receive, change: socketLost, loggedOut, refused, urgent: () => !!call });

function api(path, body) {
  const post = body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  return fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(10000), ...post }).catch(() => null);
}

// ---- login

// What has to outlive loading the page anew. With storage switched off it does not.
const recall = name => { try { return sessionStorage.getItem(name); } catch { return null; } };
const remember = (name, text) => { try { sessionStorage.setItem(name, text); } catch { /* switched off */ } };

async function boot() {
  const me = await api('/api/me');
  if (me?.status === 204) {
    enter();
    return signal.start();
  }
  if (me?.status === 401) return askTicket();
  put('bootText', '连不上服务器，正在重试…');
  setTimeout(boot, 3000);
}

function askTicket() {
  put('loginText', recall('why') ?? '');
  remember('why', '');
  if (/MicroMessenger/.test(navigator.userAgent)) {   // a ticket gets one browser in, and this would be the wrong one
    $('loginForm').hidden = true;
    put('noTicket', '请点右上角的“…”，选“在浏览器打开”，再输入登录码。');
  }
  show('login');
  tell('login', true);
  // The login can have ended while this page was not there to hear it. Before the very first one the app would ask for its permissions.
  try { if (localStorage.getItem('user')) quiet(); } catch { /* storage switched off */ }
}

function enter() {
  tell('login');
  remember('why', '');
  $('ticket').value = '';
  put('loginText', '');
  show('dial');
  if (!canTalk) notice(LOCAL.no_webrtc);
}

// The Mac app: no number at its symbol, and no notification stays.
function quiet() {
  tell('unread', 0);
  tell('seen', Number.MAX_SAFE_INTEGER);
  tell('missedSeen', true);
}

// Whoever logs in next may be somebody else, so the page begins anew and knows nothing. `why`: what the login screen says then.
// `forget`: the owner has logged out. Then also what this browser keeps goes, with what is written and not sent yet.
async function leave(why, forget) {
  if (call) finish(call, '');
  signal.stop();
  quiet();
  remember('why', why);
  remember('build', '');   // for renew(): the server may have gone back to the release before, and come forward again
  try { if (forget) localStorage.clear(); } catch { /* storage switched off */ }
  show('boot', forget && 'phone');
  if (forget) await key.forget();
  location.reload();
}

function loggedOut() {
  leave(call ? LOCAL.logged_out_in_call : LOCAL.logged_out);
}

// The cookie is good, but the key of this device is not. A page that has been in begins anew first, see leave(), and tries once more.
let keyless = false;   // the ticket is asked for because of that
function refused() {
  if (phones) return leave(LOCAL.no_key);
  keyless = true;
  remember('why', LOCAL.no_key);
  askTicket();
}

// What this browser keeps is for one user. If it is another one who has logged in, it goes, and the page begins anew.
function isSame(user) {
  const before = views.keptFor();   // another tab can have changed that since this page was loaded
  try {
    if (user !== before) localStorage.clear();
    localStorage.setItem('user', user);
  } catch { return true; }   // storage switched off: it keeps nothing
  if (user === before && user === views.user) return true;
  leave('');
  return false;
}

// Out of the whole text that was copied for somebody only the ticket stays. A field of one line has dropped the line breaks.
$('ticket').addEventListener('input', () => {
  // {2,}: with a fourth group it is the access code from before, see below.
  const [, ticket] = /(?:^|.*[^0-9A-Z])([0-9A-Z]{4}(?:\p{Pd}[0-9A-Z]{4}){2,})(?![0-9A-Z])/isu.exec($('ticket').value) ?? [];
  if (ticket) $('ticket').value = ticket;
});

const readTicket = text => clean(text).toUpperCase().replace(/[IL]/g, '1').replaceAll('O', '0');   // as the server does it
// { ticket, nonce }: what the server has not said yes to. If only its answer got lost, it knows by the nonce who asks again with a ticket that is used.
let attempt = JSON.parse(recall('attempt')) ?? {};
const keepAttempt = to => remember('attempt', JSON.stringify(attempt = to));
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('loginButton').disabled) return;
  const ticket = readTicket($('ticket').value);
  if (ticket.length === 16) return put('loginText', '以前的访问码不能用了，现在要用 12 位的登录码登录。');
  if (ticket.length !== 12) return put('loginText', `登录码有 12 位，这里有 ${ticket.length} 位。请再核对一遍。`);
  if (ticket !== attempt.ticket) keepAttempt({ ticket, nonce: crypto.randomUUID() });
  $('loginButton').disabled = true;
  put('loginText', '正在登录…');
  const res = await api('/api/login', attempt);
  if (res?.status === 400) {   // this form is from another release than the server
    remember('why', '网页刚刚更新过，请再输入一次登录码。');
    return location.reload();
  }
  const { reason } = await res?.json().catch(() => ({})) ?? {};   // only a refusal has one
  $('loginButton').disabled = false;
  if (res?.status === 204) {
    keepAttempt({});
    put('bootText', '正在连接…');
    show('boot');   // until the server has said who it is
    await key.forget();   // that of the login before
    return signal.start();
  }
  put('loginText', !res ? LOCAL.unreachable
    : [401, 429].includes(res.status) ? ticketText(reason)   // 429: wrong like the ones before. A right one always gets in
    : `服务器出错了（${res.status}），请稍后再试。`);
});

async function logout() {
  const res = await api('/api/logout', {});
  if (res?.status !== 204) return false;
  leave('', true);
  return true;
}

// Safari deletes what a page keeps, and with it the key of this device, once nobody has tapped or typed on it for 7 days. The server has to
// know when that was: only then it takes another key from here. Once in a while is enough. What comes too late to be told is left out, for the
// server would take it for a touch of now, and believe in the key for longer than Safari keeps it.
const OFTEN = 6 * 3600_000, FRESH = 60_000;
let touched = 0;   // when somebody last did
let told = 0;      // when the server last heard of it
async function tellTouch() {
  const now = Date.now(), before = told;
  if (now - touched >= FRESH || now - told <= OFTEN) return;
  told = now;
  // Safari may just have deleted it, under this open page: an iPhone that rings after a week opens the page first, and somebody taps then.
  if (!await key.keep() || !signal.send({ type: 'login.touched' })) told = before;
}
// What Safari takes for one as well: a tap, a click, something typed into a field. But no other key, like the ⌘ of ⌘-Tab.
for (const kind of ['pointerup', 'input']) addEventListener(kind, () => {
  touched = Date.now();
  tellTouch();
}, { capture: true, passive: true });

// ---- dialler

// Below the keypad on purpose: a notice that comes and goes must not move the keys under a finger.
let saidAt = 0;
function notice(text) {
  saidAt = Date.now();
  put('notice', text);
  if (text) $('notice').scrollIntoView({ block: 'nearest' });
}

// Where the owner is looking: what is on screen stays, somebody may be writing.
function report(text) {
  if (views.aside()) lastEnd = text;
  notice(text);
  draw();
}

function setNumber(text) {
  const number = clean(text);
  if ($('number').value !== number) $('number').value = number;
  notice('');
}

// The phone's own microphone stays off unless it was switched on here: the called party need not hear the room that the phone is in.
function micOff() {
  try { return localStorage.getItem('phoneMic') !== 'on'; } catch { return true; }
}

function setMicOff(off) {
  try { localStorage.setItem('phoneMic', off ? 'off' : 'on'); } catch { /* storage switched off */ }
}

// All numbers to call with. A phone that does not name its SIMs (call program 1.0) is one entry.
function lines() {
  const several = phones?.length > 1;
  return (phones ?? []).flatMap(({ id, model, sims }) => {
    const named = sims.filter(sim => Number.isInteger(sim.id));
    return !named.length ? [{ phone: id, name: model }]
      : named.map(sim => ({ phone: id, sim: sim.id, name: lineName(sim.number, sim.label, sim.slot, several && model) }));
  });
}

const idOf = ({ phone, sim }) => JSON.stringify({ phone, sim });
let choice = lastChoice();   // the number used last. {} once its SIM is gone, null if there never was one
let alone = null;            // the number this page has shown as the only one

function lastChoice() {
  try {
    const saved = JSON.parse(localStorage.getItem('sim'));
    return typeof saved === 'object' ? saved : null;   // an older page left a bare number, without the phone
  } catch { return null; }
}

function choose(line) {
  choice = line;
  try { localStorage.setItem('sim', idOf(line)); } catch { /* storage switched off */ }
}

// If the number used last is not there, no other is taken by itself, not even the only one: a call from a SIM abroad is expensive.
// Before the server has said what there is, the last choice counts: if it is gone, nothing is dialled.
function chosen() {
  if (!phones) return choice?.phone ? choice : undefined;
  const all = lines();
  if (choice) return all.find(line => idOf(line) === idOf(choice));
  // Nothing was ever chosen: the only number, but not one that has taken the place of another, perhaps just before the button is pressed.
  const [one] = all, same = !alone || (alone.phone === one?.phone && [undefined, one.sim].includes(alone.sim));
  return all.length === 1 && same ? one : undefined;
}

// The phone that the line at the top is about.
const chosenPhone = () => chosen()?.phone ?? (phones?.length === 1 ? phones[0].id : undefined);

function drawSims() {
  const all = lines(), mine = all.filter(({ phone, sim }) => phone === choice?.phone && sim !== undefined);
  if (mine.length && !mine.some(line => idOf(line) === idOf(choice))) choose({});
  const now = chosen(), plain = all.length === 1 && !!now, opened = document.activeElement === $('sim'), names = all.map(line => [idOf(line), line.name]);
  $('sim').hidden = !all.length || plain;
  $('simOne').hidden = !plain;
  if (plain) {
    put('simOneName', now.name);
    alone = now;
  }
  if (!opened && $('sim').dataset.now !== JSON.stringify(names)) {   // in an open list another number would get under the finger
    $('sim').dataset.now = JSON.stringify(names);
    $('sim').replaceChildren(new Option('选择号码', ''), ...names.map(([value, name]) => new Option(name, value)));
    $('sim').options[0].disabled = true;
  }
  const value = now ? idOf(now) : '';
  if ($('sim').value !== value) $('sim').value = value;
}

$('sim').addEventListener('change', () => {
  choose(JSON.parse($('sim').value));
  notice('');
  $('sim').blur();
  draw();
});
$('sim').addEventListener('pointerdown', () => $('sim').blur());   // left open without choosing, it may be out of date
$('sim').addEventListener('blur', draw);

function keys(box, chars, press) {
  const names = { '*': '星号', '#': '井号', '+': '加号' };
  box.prepend(...[...chars].map(char => {
    const button = document.createElement('button');
    button.textContent = char;
    if (names[char]) button.ariaLabel = names[char];
    button.onclick = () => press(char);
    return button;
  }));
}

keys($('dialKeys'), '123456789+0', char => setNumber($('number').value + char));
$('dialKeys').addEventListener('click', event => { if (event.pointerType !== 'touch') ready(); });   // so that Enter dials. After a finger it would bring up a keyboard
$('number').addEventListener('input', () => setNumber($('number').value));
$('number').addEventListener('keydown', event => {
  // 229 is Enter closing an input method, which must not dial.
  if (event.key === 'Enter' && event.keyCode !== 229 && !event.isComposing && !event.repeat) begin('sim');
});
$('delete').addEventListener('click', () => setNumber($('number').value.slice(0, -1)));
// At a computer the number can be typed at once, and Enter dials.
function ready() {
  if (views.wide.matches && views.shown() === 'dial' && !document.activeElement?.closest('input, select, .sure')) $('number').focus();
}
// WebKit goes on typing into a field that has been hidden, so the tones of a call would end up in the number.
function release() {
  const field = document.activeElement?.closest('input, textarea, select');
  if (!views.wide.matches || field?.offsetParent) return;
  field?.blur();
  getSelection()?.removeAllRanges();
}
let holding = 0;
$('delete').addEventListener('pointerdown', () => { holding = setTimeout(() => setNumber(''), 600); });
for (const type of ['pointerup', 'pointercancel', 'pointerleave']) $('delete').addEventListener(type, () => clearTimeout(holding));
$('start').addEventListener('click', () => begin('sim'));
for (const [press, ids] of [[endOther, ['otherEnd', 'comingEnd', 'stripEnd']], [answer, ['comingTake', 'stripTake']]]) {
  for (const id of ids) {
    $(id).addEventListener('click', press);
    $(id).addEventListener('mousedown', event => event.preventDefault());   // else the keyboard goes, everything moves, and the tap misses
  }
}

// ---- one call: mic -> asking -> connecting -> dialing -> ringing -> active -> ending. One that has come in is on right after connecting.

// The echo test is for one `phone`.
function begin(mode, phone) {
  const number = mode === 'sim' ? clean($('number').value) : '';
  if (call) return;
  if (!canTalk) return report(LOCAL.no_webrtc);
  if (cameIn(other)) return hint(busyText(other));
  if (mode === 'sim' && !VALID.test(number)) return notice(reasonText('bad_number'));
  const from = source(mode === 'sim' ? chosen() : { phone });
  // Never decided later: the owner has to have seen the number.
  if (!from.phone) return notice(phones?.length ? LOCAL.which_sim : signal.ready ? reasonText('phone_offline') : LOCAL.not_yet);
  talk({ dir: 'out', wanted: null, mode, number, ...from, phoneMuted: micOff() });
}

// Takes the call that rings. It is `wanted` and stays in `other` until the server has given it to this page, because it can still
// go to another one, end, or go on ringing after this has failed.
function answer() {
  if (call || !cameIn(other) || other.by) return;
  if (!canTalk) return hint(LOCAL.cannot_answer);
  other.hint = '';
  talk({ dir: 'in', wanted: other.callId, mode: 'sim', number: other.number, ...source(other), phoneMuted: true });
}

function hint(text) {
  other.hint = text;
  draw();
}

// Runs inside the tap: iOS gives the microphone and the sound only there.
async function talk(what) {
  const c = call = {
    ...what, id: null, sent: false, hungUp: false, dialled: false, activeAt: 0, timer: 0, ticker: setInterval(tick, 500), askedAt: 0,
    gaveUp: undefined, muted: false, mic: 'live', micError: '', blocked: false, lostAt: 0, downAt: 0, retryAt: 0, stats: null, statsAt: 0,
    keypad: false, digits: '', toneFailed: false, wantMuted: null, phoneMicNote: '', back: views.aside() && views.place().tab,
  };
  const change = fields => { if (c === call) { Object.assign(c, fields); draw(); } };
  c.voice = new Voice($('remote'), {
    send: (type, body) => signal.send({ type, callId: c.id, ...body }),
    link: state => {
      if (state === 'connected') change({ downAt: 0 });
      else if (!c.downAt && (state === 'disconnected' || state === 'failed')) change({ downAt: Date.now(), retryAt: Date.now() + 2000 });
    },
    mic: mic => change({ mic, micError: '' }),
    blocked: blocked => change({ blocked }),
  });
  addEventListener('beforeunload', warn);
  notice('');
  lastEnd = '';
  views.hold(true);   // before the first await: it has to belong to the tap
  show('call', 'phone');
  step('mic');
  keepAwake();
  signal.hurry();
  try {
    await c.voice.open();
  } catch (error) {
    return finish(c, (c.wanted ? LOCAL.not_taken : '') + micText(error));
  }
  if (c !== call) return;
  step('asking');
  ask();
}

function ask() {
  const c = call;
  if (!signal.ready || c.sent) return;
  c.sent = signal.send(c.wanted ? { type: 'call.answer', callId: c.wanted }
    : { type: 'call.start', number: c.number, mode: c.mode, phone: c.phone, sim: c.sim, phoneMicMuted: c.phoneMuted });
  c.askedAt = Date.now();
  draw();   // from now on the button declines the call, and has to say so
}

// What a call goes out with: { phone, sim, model }.
const source = ({ phone, sim } = {}) => ({ phone, sim, model: modelOf(phone) });
const modelOf = id => phones?.find(phone => phone.id === id)?.model;

function step(state) {
  const c = call;
  c.state = state;
  clearTimeout(c.timer);
  if (LIMIT[state]) c.timer = setTimeout(() => giveUp(c, lateText(c)), LIMIT[state] * 1000);
  draw();
}

function hangUp() {
  const c = call;
  if (!c || c.hungUp) return;
  c.hungUp = true;
  const callId = c.id ?? (c.sent && c.wanted);
  if (callId) signal.send({ type: 'call.hangup', callId });
  c.voice.close();
  if (c.sent) step('ending');
  else finish(c, c.wanted ? '' : endText(c));   // nobody has heard of it yet, so one that has come in goes on ringing
}

function giveUp(c, text, error) {
  if (c !== call) return;
  if (!c.hungUp) c.gaveUp = error?.name?.slice(0, 40) ?? 'Timeout';
  if (c.id) signal.send({ type: 'call.hangup', callId: c.id, error: c.gaveUp });
  finish(c, text);
  signal.reconnect();   // what goes on now, comes with the hello
}

function finish(c, text, ended = false) {
  if (c !== call) return;
  call = null;
  leftover = c.sent && !ended && (c.id || !c.wanted) ? c : null;   // one that has come in ends by itself if nobody really answers it
  clearTimeout(c.timer);
  clearInterval(c.ticker);
  c.voice.close();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  removeEventListener('beforeunload', warn);
  views.hold(false);
  show('dial', c.back);
  if (c.wanted && other?.callId === c.wanted) {   // it still rings, or another page has it, and that is what stands there again
    if (!other.by && !c.hungUp) other.hint = text;
    text = '';
  }
  report(text);
  renew();
}

// The phone says that it is over. After these it may ring again, or the phone needs a look. Any other is not worth a word once the next one rings.
const OPEN = ['rtc_failed', 'phone_busy', 'phone_lost', 'client_lost', 'error'];
function over(c, reason) {
  finish(c, endText(c, reason), true);
  if (c.hungUp || !OPEN.includes(reason)) saidAt = 0;
}

function endText(c, reason) {
  if (c.hungUp && c.mode === 'sim' && !c.dialled && !c.wanted) return LOCAL.cancelled;
  if (!c.hungUp && reason === 'phone_offline' && c.mode === 'sim' && phones.some(({ id }) => id !== c.phone)) return offlineText(c);
  return reasonText(c.hungUp ? 'local_hangup' : reason, c) + lengthText(c);
}

const lengthText = ({ activeAt, mode }) => (activeAt && mode === 'sim' ? `通话时长 ${clock(Date.now() - activeAt)}。` : '');

function lateText(c) {
  if (c.state === 'asking') return reasonText('no_reply', c);
  if (c.state === 'connecting') return reasonText('rtc_failed', c);
  return c.mode === 'test' ? LOCAL.test_unconfirmed : LOCAL.unconfirmed;
}

// ---- a call that is not on screen

// Any page may end it. `error`: why this page gives up by itself. Then the server knows that the owner has not asked for it, and one that
// has come in rings on.
const drop = (callId, error) => request({ type: 'call.hangup', callId, error });

function endOther() {
  if (other && drop(other.callId)) other.ending = true;
  draw();
}

// It rings, or another page has taken it. Else another page has placed it, or has left it behind.
const cameIn = one => one?.dir === 'in';

const hintFor = (one, known) => (!one.by && one.callId === known?.callId ? known.hint : '');

// Somebody calls, or there is something new about that: the number, at last, or a page has taken it.
function incoming(one) {
  const c = call;
  if (c && (c.id ?? c.wanted) === one.callId) c.number = one.number;
  if ([c?.id, leftover?.id].includes(one.callId)) return;
  other = { ...one, ending: one.callId === other?.callId && other.ending, hint: hintFor(one, other) };
  if (one.by && c?.wanted === one.callId && !c.sent) finish(c, '', true);   // else the server has our word too, and answers it
}

function elsewhere({ callId, state, reason, activeAt }) {
  const c = call, known = other?.callId === callId ? other : { callId };
  if (state !== 'ended') {
    other = { ...known, state, activeAt: activeAt && (known.activeAt || ownClock(activeAt, true)) };
    return;
  }
  other = null;
  if (c?.wanted === callId) return over(c, reason);
  const text = cameIn(known) && theirEnd(known, reason, modelOf(known.phone));
  if (!text) return;
  put('notice', text + lengthText(known));   // not scrolled to: nobody has asked for it, and a finger may be over the keys
  if (views.aside()) lastEnd = text + lengthText(known);
}

// How long, and which of the owner's numbers it is. Only the phone, if nobody knows which SIM.
function theirMore({ phone, sim, activeAt }) {
  const fits = lines().filter(line => line.phone === phone && (sim == null || line.sim === sim));
  return [activeAt && clock(Date.now() - activeAt), fits.length === 1 ? fits[0].name : modelOf(phone)].filter(Boolean).join(' · ');
}

setInterval(() => { if (other?.activeAt) draw(); }, 1000);

const clock = ms => {
  const s = Math.max(0, Math.floor(ms / 1000)), two = n => String(n).padStart(2, '0');
  return (s < 3600 ? '' : `${Math.floor(s / 3600)}:`) + `${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

function tick() {
  const c = call, now = Date.now();
  if (c.id && !c.hungUp) {
    if (c.lostAt && now - c.lostAt > 30000) return finish(c, reasonText('client_lost', c));
    // Stats come every second, so silence means a dead socket that the browser has not noticed.
    // Without the phone there are none, but the server says within 30 s how it goes on.
    if (c.statsAt && now - c.statsAt > (online(c) ? 4000 : 35000)) {
      c.statsAt = 0;
      signal.reconnect();
    }
    // The phone hangs up after 12 s without a connection, so look for a new path well before that.
    if (c.downAt && signal.ready && now > c.retryAt) newPath(c);
  }
  if (c.wanted && c.sent && !c.id && !c.hungUp && now - c.askedAt > 4000) signal.reconnect();   // a dead socket here too: sync() asks again
  draw();
}

// The phone that has this call; what the others do is no matter.
const online = c => phones.some(({ id }) => id === c.phone);

function newPath(c) {
  c.retryAt = Date.now() + 4500;
  c.voice.offer(true).catch(() => {});
}

function warn(event) {
  event.preventDefault();
  event.returnValue = '';
}

async function keepAwake() {
  if (!call || document.hidden || wakeLock?.released === false) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (call) wakeLock = lock;
    else lock.release();
  } catch { /* then the screen follows its normal timeout */ }
}

// ---- messages

function receive(m) {
  const c = call;
  answered();
  if (m.type === 'hello') {
    if (m.user && !isSame(String(m.user.id))) return;
    if (views.shown() === 'boot') enter();
    tellTouch();
    lostAt = 0;
    phones = m.phones;
    sync(m.call);
    if (other?.callId === declined && !other.by) endOther();
    declined = '';
    seek();
    build ||= m.build ?? '';
    newBuild = m.build && m.build !== build ? m.build : '';
  } else if (m.type === 'phones') {
    const before = c?.id && online(c);
    phones = m.phones;
    if (c?.id && !c.hungUp && online(c) !== before) {
      if (c.state === 'connecting') before ? clearTimeout(c.timer) : step('connecting');
      // What was sent in the meantime is lost. Not while a call is being answered: then the server says it again, and two offers would clash.
      if (!before && !c.voice.connected && !(c.wanted && c.state === 'connecting')) newPath(c);
    }
  } else if (m.type === 'call.accepted') {
    accepted(m);
  } else if (m.type === 'call.rejected') {
    // One that has come in can still go to another page, if both have asked for it in the same moment.
    if (c?.sent && (c.wanted ? m.callId === c.wanted : !c.id && !m.callId)) {
      if (m.reason === 'no_sim') choose({});
      if (m.reason === 'missed') other = null;   // over, or somebody is just declining it
      finish(c, m.reason === 'missed' ? LOCAL.over : endText(c, m.reason), true);
    }
  } else if (m.type === 'call.incoming') {
    incoming(m.call);
  } else if (c?.id && m.callId === c.id) {
    current(c, m);
  } else if (m.type === 'call.state') {
    elsewhere(m);
  }
  draw();
  for (const part of [calls, sms]) {   // last, and they cannot hurt the call
    try { part.receive(m); } catch (error) { console.error(error); }
  }
  renew();
}

// The server has newer files than this page, or the SMS part got lost on a bad line, and in WebKit a second import() does not bring it.
// Once for each reason, or a mistake there would load the page for ever.
function renew() {
  const why = newBuild || (smsMissing && `${build} without SMS`);
  // The number dialled last is in the list below as well.
  if (!why || call || leftover || cameIn(other) || !['', lastNumber].includes($('number').value) || sms.writing()) return;
  try {
    if (sessionStorage.getItem('build') === why) return;
    sessionStorage.setItem('build', why);
  } catch { return; }
  location.reload();
}

// Sends what is answered soon. A dead socket that the browser has not noticed would swallow it; during a call tick() looks for that.
// But sms.seen and calls.seen are not always answered, bark.test waits for Apple, up to 18 s, and share.test for the phone, up to 25 s.
const SLOW = { 'bark.test': 20_000, 'share.test': 27_000 };
function request(m) {
  const sent = signal.send(m);
  if (sent && !m.type.endsWith('.seen')) unanswered ||= setTimeout(() => { if (!call) signal.reconnect(); }, SLOW[m.type] ?? ANSWER);
  return sent;
}

function answered() {
  clearTimeout(unanswered);
  unanswered = 0;
}

function current(c, m) {
  if (m.type === 'call.state') progress(c, m, true);
  else if (m.type === 'call.stats') Object.assign(c, { stats: m, statsAt: Date.now() });
  else if (m.type === 'rtc.answer') c.voice.answer(m.sdp).catch(error => broken(c, error));
  else if (m.type === 'rtc.ice') c.voice.candidate(m.candidate);
  else if (m.type === 'call.phoneMic') {
    const refused = c.wantMuted !== null && c.wantMuted !== m.muted;
    c.phoneMicNote = !refused ? '' : m.muted ? '拨号手机没能打开话筒。' : '拨号手机关不掉话筒，对方可能听到它旁边的声音。';
    c.phoneMuted = m.muted;
    c.wantMuted = null;
  }
}

function accepted({ callId, iceServers }) {
  const c = call;
  if (c?.id === callId) return;
  if (!c?.sent || c.id || (c.wanted ?? callId) !== callId) return drop(callId);   // it came after this page had given up
  c.id = callId;
  if (c.wanted) other = null;
  c.model ??= modelOf(c.phone);   // not known if it was pressed before hello
  if (c.hungUp) return signal.send({ type: 'call.hangup', callId });
  if (c.mode === 'sim' && !c.wanted) {
    lastNumber = c.number;
    choose({ phone: c.phone, sim: c.sim });
  }
  c.statsAt = Date.now() + 6000;   // for tick(): after 10 s without a word the socket may be dead
  step('connecting');
  c.voice.connect(iceServers).catch(error => broken(c, error));
}

// The browser could not do its part of the audio.
function broken(c, error) {
  if (c.hungUp) return;
  console.error(error);
  giveUp(c, reasonText(c.dialled ? 'error' : 'no_voice', c), error);
}

function progress(c, { state, reason, activeAt }, live) {
  if (state === 'ended') {
    over(c, reason);
    return;
  }
  if (!['connecting', 'dialing', 'ringing', 'active'].includes(state)) return;   // `incoming` until it is on, also while it is being taken
  const now = !c.dialled && state !== 'connecting';
  c.dialled ||= now;
  if (now || (c.dialled && !c.statsAt)) c.statsAt = Date.now() + 6000;   // the first stats are due 10 s from now
  if (state === 'active') c.activeAt ||= ownClock(activeAt, live);
  if (!c.hungUp && c.state !== state) step(state);
}

// activeAt is another device's clock. A change seen live happened just now, so a big difference is clock error.
function ownClock(activeAt, live) {
  const now = Date.now();
  return Math.abs(now - activeAt) < 3000 || (!live && activeAt < now) ? activeAt : now;
}

// After a hello: bring this page and the server back to the same view of the call.
function sync(remote) {
  const c = call, left = leftover, known = other;
  other = leftover = null;
  if (c?.id && c.id === remote?.callId) {
    c.lostAt = 0;
    if (c.hungUp) return drop(c.id);
    signal.send({ type: 'call.resume', callId: c.id });
    Object.assign(c, { phone: remote.phone, phoneMuted: remote.phoneMicMuted, wantMuted: null });
    progress(c, remote);
    if (c === call && !c.voice.connected) newPath(c);
    return;
  }
  if (remote && left && (left.id ? left.id === remote.callId : remote.state === 'connecting')) drop(remote.callId, left.gaveUp);
  else if (remote) other = { ...remote, activeAt: remote.activeAt && ownClock(remote.activeAt), hint: hintFor(remote, known) };
  if (c?.id) finish(c, c.hungUp ? endText(c) : LOCAL.gone, true);
  else if (c?.wanted && c.wanted !== remote?.callId) finish(c, LOCAL.over, true);
  else if (c?.state === 'asking') ask();
}

function socketLost() {
  const c = call;
  answered();
  if (c?.sent && !c.id) {
    if (c.hungUp || !c.wanted) return finish(c, c.hungUp ? endText(c) : LOCAL.server_lost);
    c.sent = false;   // sync() asks again. Nobody takes a call twice by that, while one that is placed twice would be two
  }
  if (c?.id) c.lostAt ||= Date.now();
  if (!lostAt) {
    lostAt = Date.now();
    setTimeout(draw, LONG_LOST + 100);
  }
  draw();
}

// ---- call screen

const isAway = () => lostAt && Date.now() - lostAt > LONG_LOST;

function draw() {
  if (isAway() && cameIn(other)) other = null;   // it may be over by now. The next hello knows
  drawSims();
  const id = chosenPhone(), phone = phones?.find(one => one.id === id);
  const [look, text] = !canTalk ? ['off', '这个浏览器打不了电话'] : !signal.ready ? ['wait', '正在连接服务器…'] : !phones.length ? ['off', '拨号手机不在线']
    : !phone ? ['on', `${phones.length} 台拨号手机在线`]
    : phone.busy ? ['wait', `拨号手机正在通话 · ${phone.model}`] : ['on', `拨号手机在线 · ${phone.model}`];
  $('phone').dataset.look = look;
  put('phone', text);
  $('start').ariaDisabled = !canTalk || cameIn(other) || (signal.ready && !phones.length);
  drawOther();
  if (call) drawCall(call);
  drawStrip();
  tellApp();
}

function tellApp() {
  const rings = !call && cameIn(other) && !other.by && !other.ending;
  tell('ring', rings ? { id: other.callId, who: nameOf(other.number), line: theirMore(other), hint: other.hint } : null);
  tell('call', call && { muted: call.muted });
}

let drawn = '';     // the call whose buttons are shown, and who has it
let guarding = 0;

function drawOther() {
  $('other').hidden = !other || cameIn(other);
  if (!$('other').hidden) {
    const what = other.mode === 'test' ? '回声测试' : '通话', number = other.number ? `：${pretty(other.number)}` : '';
    put('otherText', `还有一个${what}没有结束${number}（${stateText(other).replace('…', '')}）。`);
  }
  const one = !call && cameIn(other) ? other : null, now = one ? `${one.callId} ${one.by}` : '';
  if (now !== drawn) {
    guard();
    // Nothing old may stand below a call that rings. What is new says why it could not be taken: then it rings on under another id.
    if (one && !one.by && Date.now() - saidAt > 3000) put('notice', '');
  }
  drawn = now;
  $('coming').hidden = !one;
  for (const id of ['coming', 'bar']) $(id).classList.toggle('rings', !!one && !one.by);
  put('comingText', one ? theirText(one) : '');
  for (const at of ['coming', 'strip']) {
    const end = $(`${at}End`), take = $(`${at}Take`);
    put(`${at}More`, one ? theirMore(one) : '');
    put(`${at}Hint`, one?.hint ?? '');
    end.hidden = !one;
    take.hidden = !one || !!one.by;
    take.disabled = !!one?.ending;
    end.disabled = !signal.ready || !!one?.ending;
    put(end.id, one?.by ? '挂断' : '拒接');
  }
}

// They come, change and go by themselves: a tap aimed at what was in their place must not press them, nor one aimed at them the green button.
function guard() {
  const set = on => { for (const id of ['comingEnd', 'comingTake', 'stripEnd', 'stripTake', 'start', 'simCell']) $(id).inert = on; };
  set(true);
  clearTimeout(guarding);
  guarding = setTimeout(set, 500, false);
}

// Beside the calls: what goes on with the call, or how it ended.
function drawStrip() {
  const c = call, [trouble] = c && !c.hungUp ? problem(c) : [];
  const text = trouble ?? (c ? [stateText(c), c.mode === 'sim' && nameOf(c.number), c.activeAt && clock(Date.now() - c.activeAt)].filter(Boolean).join(' · ')
    : cameIn(other) ? theirText(other) : other ? LOCAL.other_call : lastEnd || (isAway() ? LOCAL.reconnecting : ''));
  $('strip').hidden = !text;
  $('strip').disabled = !c && (other ? cameIn(other) : !lastEnd);
  $('strip').dataset.look = trouble ? 'bad' : c ? 'call' : 'note';
  put('stripText', text);
}

function drawCall(c) {
  const test = c.mode === 'test', active = c.state === 'active';
  put('who', test ? '回声测试' : nameOf(c.number));
  put('state', stateText(c));
  put('time', c.activeAt ? clock(Date.now() - c.activeAt) : '');
  $('hint').hidden = !test || c.hungUp;

  const [trouble, fix] = c.hungUp ? [] : problem(c);
  $('alert').hidden = !trouble;
  put('alertText', trouble ?? '');
  $('fix').hidden = !fix;
  put('fix', fix ?? '');

  $('mute').ariaPressed = c.muted;
  $('mute').querySelector('use').setAttribute('href', c.muted ? '#i-mic-off' : '#i-mic');
  put('muteText', c.muted ? '已静音' : '静音');
  $('mute').disabled = $('end').disabled = c.hungUp;
  put('endText', c.sent ? '挂断' : '取消');
  $('padToggle').disabled = !active;
  $('padToggle').ariaExpanded = c.keypad;
  $('pad').hidden = !c.keypad;
  $('details').hidden = c.keypad;
  put('digits', c.digits);

  meter('up', c.stats?.upLevel);
  meter('down', c.stats?.downLevel);
  put('downName', test ? '回来的声音' : '对方声音');
  put('route', !c.stats ? '' : c.stats.relay ? '语音经服务器中转' : '语音直连手机');

  $('phoneMicRow').hidden = test;
  $('phoneMic').checked = !(c.wantMuted ?? c.phoneMuted);
  // Until its audio is open, which the first stats tell, the phone cannot answer.
  $('phoneMic').disabled = !c.stats || c.hungUp || !signal.ready || c.wantMuted !== null;
  put('phoneMicText', c.wantMuted !== null ? '正在切换…'
    : c.phoneMicNote || (c.phoneMuted ? '已关闭，对方只听到你在这里说的话' : '已打开，对方也能听到那台手机旁边的声音'));
}

function problem(c) {
  const long = since => since && Date.now() - since > 800;
  if (c.blocked) return ['浏览器拦住了声音。', '打开声音'];
  if (c.mic !== 'live') return [c.micError || `麦克风${c.mic === 'lost' ? '断开' : '被系统暂停'}了，对方听不到你。`, '重新打开麦克风'];
  if (long(c.lostAt)) return ['和服务器的连接断了，正在重连…'];
  if (long(c.downAt)) return ['语音断了，正在恢复…'];
  if (c.id && !online(c)) return ['手机和服务器断开了，正在等它恢复…'];
  if (c.toneFailed) return ['刚才的按键音没有发出去，请再按一次。'];
  return [];
}

function meter(id, level) {
  const value = call.statsAt && Date.now() - call.statsAt < 3000 ? Math.sqrt(Math.min(1, Math.max(0, level || 0))) : 0;
  $(id).firstElementChild.style.transform = `translateX(${Math.round(value * 100) - 100}%)`;
  $(id).ariaValueNow = Math.round(value * 100);
}

async function press(key) {
  const c = call;
  if (c?.state !== 'active') return;
  c.digits = (c.digits + key).slice(-24);
  draw();
  c.toneFailed = !await c.voice.tone(key);
}

keys($('toneKeys'), TONE_KEYS, press);
$('end').addEventListener('click', hangUp);
$('mute').addEventListener('click', () => {
  call.muted = !call.muted;
  call.voice.mute(call.muted);
  draw();
});
$('padToggle').addEventListener('click', () => {
  call.keypad = !call.keypad;
  draw();
});
$('fix').addEventListener('click', () => {
  const c = call;
  if (c.blocked) return c.voice.play();
  c.voice.openMic().catch(error => {
    c.micError = micText(error);
    draw();
  });
});
$('phoneMic').addEventListener('change', () => {
  const c = call, wantMuted = !$('phoneMic').checked;
  if (!signal.send({ type: 'call.phoneMic', callId: c.id, muted: wantMuted })) return draw();
  if (!c.wanted) setMicOff(wantMuted);   // one that comes in starts with it off, whatever was chosen before
  Object.assign(c, { wantMuted, phoneMicNote: '' });
  draw();
  clearTimeout(c.micTimer);
  c.micTimer = setTimeout(() => {
    if (c !== call || c.wantMuted === null) return;
    Object.assign(c, { wantMuted: null, phoneMicNote: '拨号手机没有回应，话筒没有切换。' });
    draw();
  }, 5000);
});

addEventListener('keydown', event => {
  if (event.target.closest?.('input, textarea, select')) return;
  if (views.shown() === 'dial' && /^[\d+]$|^Backspace$/.test(event.key)) ready();   // the field gets this key too
  if (views.shown() !== 'call') return;
  if (!TONE_KEYS.includes(event.key) || event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();   // or macOS beeps, because nobody has taken the key
  if (!event.repeat) press(event.key);
});
addEventListener('touchstart', () => {}, { passive: true });   // without a listener iOS never applies :active
addEventListener('pagehide', hangUp);
addEventListener('pageshow', () => signal.hurry());
addEventListener('online', () => signal.reconnect());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    key.keep();   // Safari can also have deleted it right after the tap
    return;
  }
  keepAwake();
  // The server drops a page that was suspended; the browser may not have noticed yet. And a call that rang then may be over.
  if (!call && (cameIn(other) || Date.now() - hiddenAt > 20000)) signal.reconnect();
  else signal.hurry();
});

$('strip').addEventListener('click', () => views.tab('phone'));
let before = '';
views.watch(() => {
  if (before !== views.shown()) {
    release();
    for (const wait of [0, 550]) setTimeout(ready, wait);   // one that comes by itself takes nothing at first
  }
  before = views.shown();
  if (views.aside()) {
    if (call?.back) call.back = before;   // the tabs are called like their screens
    if (!$(before).contains($('bar'))) $(before).prepend($('bar'));   // both screens have it at the top
    return;
  }
  if (!lastEnd) return;
  lastEnd = '';
  draw();
});

// ---- the notifications open #call, or #sms= and the key of a thread

function follow() {
  const [link, key = ''] = location.hash.slice(1).split('=');
  let thread = '';
  if (!link) return;
  try { thread = decodeURIComponent(key); } catch { /* cut short: the list is as near as one can get */ }
  views.land(link === 'sms' ? { tab: 'sms', screen: thread && 'thread', thread } : { tab: 'phone' });
  sought = link === 'call' && !call;
  if (sought) signal.reconnect();   // a page that has slept may know nothing of it. Without effect before the login
}

// Whoever has tapped the notification of a call knows of it, so the phone need not ring any more.
function seek() {
  if (!sought) return;
  sought = false;
  if (cameIn(other) && !other.by) signal.send({ type: 'call.silence', callId: other.callId });
  else if (!other && !call) notice(LOCAL.over);
}

addEventListener('hashchange', follow);

calls.start({ send: request, dial: again, several: () => lines().length > 1, say: notice });

// From the list. On a phone that brings the keys under the finger, and a second tap must not press them.
function again(number) {
  setNumber(number);
  if (!scrollY) return ready();
  scrollTo(0, 0);
  $('dial').inert = true;
  setTimeout(() => { $('dial').inert = false; }, 500);
}

// Calling works without it.
import('./smsview.js').then(part => {
  part.start({ send: request, inCall: () => !!call, dial: number => { setNumber(number); views.dialler(); }, test: phone => begin('test', phone), logout });
  sms = part;
  early.splice(0).forEach(m => part.receive(m));
}).catch(error => {
  console.error(error);
  sms = { receive() {}, writing: () => false };
  smsMissing = true;
  if (signal.ready) renew();
});

// A connection that has died without a word shows only when something is asked. A page can stay in front for hours, in the Mac app behind a closed
// window for weeks, and then nothing would ring. The login has to be renewed now and then, too.
let renewedAt = Date.now();
setInterval(() => {
  if (!signal.ready || call || (document.hidden && !inApp)) return;   // during a call tick() looks
  request({ type: 'ping' });
  if (Date.now() - renewedAt < 6 * 3600_000) return;
  renewedAt = Date.now();
  api('/api/me');
}, 20_000);

// For the Mac app. `id`: the call its panel is about, there may be another one by now.
const about = (id, act) => { if (other?.callId === id) act(); };
obey({
  answer: id => about(id, answer),
  decline: id => about(id, () => {
    endOther();
    if (!other?.ending) declined = id;   // then with the next hello. The panel has gone already
  }),
  hangUp,
  mute: () => { if (call) $('mute').click(); },
  tab: views.tab,
  open: thread => views.open('thread', thread),   // also before the SMS part is here: then withTabs() shows it
  wake: () => {
    // The chip of the Mac may only have been out of reach for a while. Then its key is still the right one.
    if (keyless && views.shown() === 'login' && !$('ticket').value) location.reload();
    else if (!call) signal.reconnect();
  },
});

follow();
boot();
