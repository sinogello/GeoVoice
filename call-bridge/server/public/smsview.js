// The SMS screen: the list of threads, and one thread or a new SMS.
import * as sms from './sms.js';
import { data } from './sms.js';
import { paired } from './phones.js';
import * as settings from './settings.js';
import * as views from './views.js';
import { inApp, obey, tell, unread } from './host.js';
import { MAX, clock, day, findCode, lengthText, refusedText, stateText, timeText, when } from './smstext.js';
import { VALID, clean, lineName, pretty } from './number.js';
import { $, button, copy, count, keep, make, put, twice } from './dom.js';

const UNREACHED = '现在连不上服务器，没有删除。';
const nice = key => (VALID.test(key) ? pretty(key) : key);

let host = {};         // send(message) -> boolean, inCall(), dial(number), and what the settings need
let here = {};         // place() as last drawn, and `on`: the SMS screen is up
let due = 0;
let line = null;       // with which of the owner's numbers this SMS goes out; `chosen` if the owner has said so, or has begun to write
let chosen = null;
let picked = null;     // the message whose buttons are shown
let newSince = null;   // `seen` when the tab was opened: what came later is bold
let fresh = false;     // a thread has been opened, and its field has not had the focus yet
const opened = new Map();   // thread -> the last SMS in it that has been on screen
const resent = new Set();   // offers 重发 no more: a tap too many would send it once too often

export function start(on) {
  host = on;
  sms.start({ send: host.send, inCall: host.inCall, changed: draw, refiled, refused });
  settings.start(on);
  obey({ write });
  views.watch(moved);
  views.withTabs();
  setInterval(draw, 20_000);   // 正在发送 does not stay for ever, and 今天 becomes 昨天
}

export function receive(m) {
  sms.receive(m);
  settings.receive(m);
  if (m.type === 'hello' && here.on) newSince ??= data.seen;
  if (inApp) announce(m);
  if (m.type === 'sms.messages' && m.before == null && m.thread === views.linked() && !m.messages.length) views.swap('', undefined);   // there is no such thread
}

// The app shows what is new, also after it was away. Once, and not what has been seen anywhere.
let behind = true;   // until the list is here. It tells what has come in the meantime
function announce(m) {
  const list = m.type === 'sms.threads' && m.before == null;
  if (m.type === 'hello' || list) behind = !list;
  const all = list ? m.threads.map(({ last }) => last) : m.type === 'sms' && !behind ? m.messages ?? [] : [];
  const last = localStorage.getItem('sms.told'), upTo = last === null ? Infinity : Number(last);   // the first list of all is old
  const news = all.filter(({ dir, seq, read }) => dir === 'in' && !read && seq > Math.max(upTo, data.seen));
  if (list || all.length) localStorage.setItem('sms.told', Math.max(Number(last), ...all.map(({ seq }) => seq)));
  if (news.length && !(here.on && views.looking())) {
    tell('sms', news.map(({ id, seq, thread, line, text }) => ({ id, seq, thread, who: nice(thread), line: nameOfId(line), text: text || '（空短信）', code: findCode(text) })));
  }
  if (!data.ready) return;
  unread('sms', data.unread);
  tell('seen', data.seen);
}

/** Loading the page again would disturb. */
export const writing = () => !!($('text').value || $('to').value) || settings.writing() || data.outbox.some(entry => entry.state === 'waiting');

function moved(place) {
  const before = here;
  here = { ...place, on: views.shown() === 'sms' };
  if (!here.on) newSince = null;
  else {
    if (!before.on) {
      newSince = data.ready ? data.seen : null;
      setTimeout(draw, 550);   // one that comes by itself takes nothing before, not even the focus
    }
    if (!before.on || before.screen !== here.screen || before.thread !== here.thread) enter();
  }
  draw();
}

function enter() {
  const { screen, thread } = here, writes = screen === 'thread' || screen === 'new';
  $('threads').hidden = !!screen;
  $('thread').hidden = !writes;
  $('toRow').hidden = screen !== 'new';   // now, not with the next frame: it gets the focus inside the tap
  keepThread();
  sms.openThread(screen === 'thread' ? thread : null);
  const { text = '', to = '', line: number = null } = writes ? sms.draft(thread ?? '') : {};
  $('text').value = text;
  $('text').placeholder = views.wide.matches ? '回车发送，Shift + 回车换行' : '短信';
  $('to').value = to;
  fresh = screen === 'thread' && views.wide.matches;
  chosen = number;
  picked = null;
  say('');
  grow();
}

const say = text => put($('say'), text);

// ---- drawing: at most once per frame, and never on the clock of the call screen

function draw() {
  due ||= requestAnimationFrame(() => {
    due = 0;
    count($('unread'), data.unread);
    $('toSms').ariaLabel = data.unread ? `短信，${data.unread} 条未读` : '短信';
    if (!here.on) return;
    if (here.screen) drawThread();
    if (!here.screen || views.wide.matches) drawThreads();
  });
}

function drawThreads() {
  const list = [...data.threads.values()].sort((a, b) => b.last.seq - a.last.seq), none = data.ready && !paired().length;
  $('noPhone').hidden = !none;
  $('compose').hidden = !data.ready || none;
  // An SMS to somebody new has no thread before the server has it, and the thread of another one can be further down than what is loaded.
  const rows = [...data.outbox.filter(entry => !data.threads.has(entry.thread)).reverse(), ...list];
  put($('nothing'), !data.loaded || none || rows.length ? '' : '还没有短信。手机连接以后收到的短信会显示在这里，以前的不会补上来。');
  $('moreThreads').hidden = !data.moreThreads;
  keep($('threadList'), rows, row => row.key ?? row.id, createRow, fillRow);
  if (data.loaded && views.looking()) sms.seen();
}

function createRow(row) {
  const key = row.key ?? row.thread, item = make('li'), open = button('', '', () => (key ? views.open('thread', key) : views.open('new')));
  open.append(make('b'), make('time'), make('span', 'last'));
  item.append(open);
  return item;
}

function fillRow(item, row) {
  const [who, time, last] = item.firstChild.children;
  const unsent = row.key === undefined ? row : data.outbox.findLast(entry => entry.thread === row.key), shown = unsent ?? row.last;
  const [state, tone] = shown.dir === 'in' ? [] : stateText(shown);
  put(who, nice(row.key ?? row.to));
  put(time, when(shown.at));
  put(last, (tone ? state.replace(/[：，。].*/, '：') : shown.dir === 'in' ? '' : '我：') + (shown.text || '（空短信）'));
  last.dataset.tone = tone ?? '';
  item.firstChild.ariaCurrent = here.screen === 'thread' && row.key === here.thread ? 'true' : null;
  item.firstChild.classList.toggle('new', newSince !== null && row.lastIn > Math.max(newSince, opened.get(row.key) ?? 0));
}

function drawThread() {
  const isNew = here.screen === 'new', key = isNew ? '' : here.thread, thread = data.threads.get(key);
  const messages = [...data.messages.values()].sort((a, b) => a.seq - b.seq);
  const all = [...messages, ...data.outbox.filter(entry => entry.thread === key)];
  const canReply = isNew || VALID.test(key);
  // Who reads older ones keeps the place when another one comes. Safari does not do that by itself.
  const log = $('log'), top = element => element.getBoundingClientRect().top;
  const reading = log.scrollTop < -1 && [...$('messages').children].find(li => li.className !== 'day' && top(li) >= top(log)), was = reading && top(reading);
  put($('peer'), isNew ? '新短信' : nice(key));
  $('callPeer').hidden = !canReply || isNew || host.inCall();
  $('erase').hidden = !messages.length;
  $('older').hidden = !data.older;
  put($('noReply'), !data.ready ? '' : !canReply ? '这里没有对方的号码，不能回复。'
    : lines().length ? '' : paired().length ? '手机里没有读到 SIM 卡，不能发短信。请看“设置”里的“手机”。' : '还没有连接手机，不能发短信。');
  $('composer').hidden = !canReply || !lines().length;
  drawLine(messages.findLast(message => message.line !== null)?.line ?? thread?.last?.line ?? null);
  const mixed = new Set(messages.map(message => message.line)).size > 1;
  keep($('messages'), withDays(all), item => item.day ?? item.id, item => (item.day ? make('li', 'day') : createMessage(item)),
    (li, item) => (item.day ? put(li, item.text) : fillMessage(li, item, mixed)));
  if (reading && reading.isConnected) log.scrollTop += top(reading) - was;
  if (fresh && !$('composer').hidden && !$('sms').inert) {
    fresh = false;
    $('text').focus();
  }
  // The newest one is out of sight while somebody reads older ones.
  if (thread && views.looking() && log.scrollTop >= -1) {
    opened.set(key, thread.lastIn);
    sms.seen(key);
  }
}

function withDays(messages) {
  let before = '';
  return messages.flatMap(message => {
    const text = day(message.at), first = text !== before;
    before = text;
    return first ? [{ day: `day ${message.id}`, text }, message] : [message];
  });
}

function createMessage(message) {
  const mine = message.dir !== 'in', item = make('li', mine ? 'out' : 'in'), code = mine ? null : findCode(message.text);
  item.append(make('span', 'said', mine ? '我：' : '对方：'), make('p', message.text ? 'text' : 'text dim', message.text || '（空短信）'));
  if (code) item.append(button('code', `复制 ${code}`, event => copy(event.currentTarget, code)));
  item.append(make('small'), make('p', 'why'), make('div', 'todo'));
  item.onclick = event => {
    if (event.target.closest('button') || String(getSelection())) return;
    picked = picked === message.id ? null : message.id;
    draw();
  };
  return item;
}

function fillMessage(item, message, mixed) {
  const [state, tone, todo] = message.dir === 'in' ? ['', '', []] : stateText(message);
  const [small, why, buttons] = [...item.children].slice(-3);
  put(small, [message.thread === '' && `给 ${nice(message.to)}`, message.dir === 'in' ? timeText(message) : clock(message.at), mixed && nameOfId(message.line), !tone && state].filter(Boolean).join(' · '));
  put(why, tone ? state : '');
  // Nobody may lose sight of an SMS that is still on its way.
  const stays = ['waiting', 'queued', 'accepted'].includes(message.state);
  const all = (picked === message.id ? [...new Set([...todo, 'copy', ...(stays ? [] : ['delete'])])] : todo).filter(what => what !== 'again' || !isResent(message));
  if (buttons.dataset.now === String(all)) return;
  buttons.dataset.now = String(all);
  buttons.replaceChildren(...all.map(what => {
    if (what === 'again') return button('plain', '重发', () => again(message));
    if (what === 'copy') return button('plain', '复制全文', event => copy(event.currentTarget, message.text));
    const erase = button('plain', '删除');
    twice(erase, '确定删除？', () => remove(message));
    return erase;
  }));
}

// ---- one message

const isUnsent = message => message.seq === undefined;
const isResent = ({ id }) => resent.has(id) || data.outbox.some(entry => entry.instead === id);

function remove(message) {
  if (isUnsent(message)) sms.forget(message.id);
  else if (!sms.erase({ id: message.id })) say(UNREACHED);
}

function again(message) {
  const { thread, to, line: number, text, state, error } = message;
  if (isResent(message)) return;
  resent.add(message.id);
  if (isUnsent(message)) sms.forget(message.id);
  // It takes the place of one that certainly did not go out.
  const instead = state === 'failed' && !error?.startsWith('partial') ? message.id : undefined;
  sms.send({ thread, to: to ?? thread, line: number, text, instead });
  $('log').scrollTop = 0;
}

// ---- which number it goes out from

const lines = () => paired().flatMap(device => device.lines.filter(({ active }) => active).map(one => ({ ...one, device })));
const trouble = ({ device }) => (!device.online ? '手机不在线' : !device.canSend ? '手机上没有允许发短信' : '');

const nameOf = (one, model) => (one ? lineName(one.number, one.carrier || one.name, one.slot, model) : '');
const nameOfId = id => nameOf(data.devices.flatMap(device => device.lines).find(one => one.id === id));

// `last`: the line of the last SMS in this thread. Another number than that one is never taken without a word.
function drawLine(last) {
  const all = lines(), usable = all.filter(one => !trouble(one)), isNew = here.screen === 'new';
  if (isNew) last = sms.lastLine();
  const has = (list, id) => list.some(one => one.id === id);
  line = has(all, chosen) ? chosen : has(usable, last) ? last
    : usable.length === 1 && (all.length === 1 || isNew || last === null) ? usable[0].id : null;
  const one = all.length === 1 ? all[0] : usable.length === 1 && usable[0].id === line ? usable[0] : null;
  const several = new Set(all.map(({ device }) => device.id)).size > 1;
  const full = other => nameOf(other, several && other.device.model) + (trouble(other) && `（${trouble(other)}）`);
  $('line').hidden = !!one;
  $('oneLine').hidden = !one;
  if (one) {
    line = one.id;
    return put($('oneLine').lastChild, full(one));
  }
  const options = all.map(other => [other.id, full(other), !!trouble(other)]), now = JSON.stringify(options);
  if ($('line').dataset.now !== now) {   // an open list must not be built again
    $('line').dataset.now = now;
    $('line').replaceChildren(...[['', usable.length ? '请选择号码' : '现在没有能用的号码', true], ...options].map(([id, text, off]) => {
      const option = new Option(text, id);
      option.disabled = off;
      return option;
    }));
  }
  if ($('line').value !== String(line ?? '')) $('line').value = line ?? '';
}

// ---- writing

const saveDraft = () => sms.setDraft(here.thread ?? '', { text: $('text').value, to: $('to').value, line: chosen });

function grow() {
  const field = $('text'), { length } = field.value, long = length > MAX;
  if (!CSS.supports('field-sizing', 'content')) {
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight + 2}px`;
  }
  put($('length'), lengthText(field.value));
  $('length').dataset.tone = length >= 900 ? 'bad' : '';
  put($('send'), long ? '太长' : '发送');
  $('send').classList.toggle('off', long || !field.value.trim());
}

function submit() {
  const text = $('text').value, isNew = here.screen === 'new', to = isNew ? clean($('to').value) : here.thread;
  if (!text.trim()) return;
  if (text.length > MAX) return say(refusedText('bad_text'));
  if (!VALID.test(to)) {
    $('to').focus();
    return say(refusedText('bad_number'));
  }
  if (line === null) return say(lines().every(trouble) ? '没有发出去：现在没有能用的号码。' : '还没有发：请先选择用哪个号码发。');
  say('');
  sms.send({ thread: isNew ? '' : to, to, line, text });
  $('text').value = '';
  saveDraft();
  grow();
  $('log').scrollTop = 0;
}

// The server has put an SMS from here into another thread than the one it was written in, or into its first one.
// If that is still on screen, the right one takes its place, with what is being written.
function refiled({ thread, to }, message) {
  const { text = '', to: typed = '' } = sms.draft(thread), onScreen = here.on && (thread ? here.thread === thread : here.screen === 'new');
  if (!thread && (clean(typed) !== to || (text && !onScreen))) return;
  if (!thread || onScreen) sms.setDraft(thread, {});
  if (!onScreen) return;
  const there = sms.draft(message.thread).text;
  if (text) sms.setDraft(message.thread, { text: there ? `${there}\n${text}` : text, line: chosen });
  views.swap('thread', message.thread);
}

// Nothing goes out. true: the text is back in the field; else it stays where it is and says so itself.
function refused(entry, reason) {
  const isNew = !entry.thread, to = clean($('to').value);
  if (!here.on || reason === 'too_old' || reason === 'id_used' || $('text').value) return false;
  if (here.screen !== (isNew ? 'new' : 'thread') || (isNew ? to && to !== entry.to : here.thread !== entry.thread)) return false;
  $('text').value = entry.text;
  if (isNew) $('to').value = entry.to;
  chosen = reason === 'no_line' ? null : entry.line;
  saveDraft();
  grow();
  say(refusedText(reason));
  return true;
}

$('text').addEventListener('input', () => {
  chosen ??= line;   // from now on it does not change by itself
  saveDraft();
  grow();
});
$('to').addEventListener('input', saveDraft);
$('line').addEventListener('change', () => {
  chosen = Number($('line').value);
  saveDraft();
  say('');
  draw();
});
$('to').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.keyCode === 229 || event.isComposing) return;
  event.preventDefault();   // else the line break goes into the field that has the focus now
  $('text').focus();
});
$('text').addEventListener('keydown', event => {
  // 229 is Enter closing an input method, which must not send.
  if (event.key !== 'Enter' || event.keyCode === 229 || event.isComposing) return;
  if (!(event.metaKey || event.ctrlKey || (views.wide.matches && !event.shiftKey && !event.altKey))) return;
  event.preventDefault();   // also when the key repeats, or that would leave empty lines
  if (!event.repeat) submit();
});
$('composer').addEventListener('submit', event => {
  event.preventDefault();
  submit();
});
// Else the tap takes the focus from the field first: the keyboard goes, everything moves, and the tap misses.
$('send').addEventListener('mousedown', event => event.preventDefault());

function write() {
  if (!sms.draft('').text) sms.setDraft('', {});
  views.open('new');
  $('to').focus();
}
$('compose').addEventListener('click', write);
$('firstPhone').addEventListener('click', settings.addPhone);
$('callPeer').addEventListener('click', () => host.dial(here.thread));
$('moreThreads').addEventListener('click', sms.askThreads);
$('older').addEventListener('click', sms.askOlder);
let upTo = 0;   // what comes between the two taps has not been asked about
const keepThread = twice($('erase'), '确定删除？', () => {
  if (!sms.erase({ thread: here.thread, upTo })) return say(UNREACHED);
  for (const entry of data.outbox) if (entry.thread === here.thread && entry.state === 'refused') sms.forget(entry.id);
  views.close();
}, on => {
  $('eraseNote').hidden = !on;
  if (on) upTo = Math.max(...[...data.messages.values()].map(({ seq }) => seq));
});
$('log').addEventListener('scroll', () => { if (data.unread && $('log').scrollTop >= -1) draw(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) draw(); });
addEventListener('focus', draw);
