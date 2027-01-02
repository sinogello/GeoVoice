// The phones, one of the settings, and how one is added.
import { data } from './sms.js';
import { AWAY, leftText, moment, problemText } from './smstext.js';
import { pretty } from './number.js';
import { $, button, copy, keep, make, put, twice, warn } from './dom.js';

let host = {};         // send(message) -> boolean, inCall(), test(phone), changed()
let callers = [];      // the phones that are connected for calls. From 3.0 on the call program has the id of its phone
let own = [];          // the call programs from before that with a token of their own, connected or not: { id, model }
let adding = false;
let code = null;       // { digits, ends, known: who was here with one before }
let said = '';
let ticker = 0;
const wishes = new Map();   // phone -> how its switch for Telegram was set here, until the server says the same

export function start(on) {
  host = on;
  put($('origin'), location.origin);
}

export const paired = () => data.devices.filter(device => device.paired);
const isDevice = ({ id }) => data.devices.some(device => device.id === id);
const canCall = ({ version }) => parseFloat(version) >= 3;   // the app has the call program in it
const OFF = 'calls_off';   // the owner has not switched calls on there, so nothing is wrong
const isAboutCalls = word => word.startsWith('calls_');
const troubles = ({ problems }) => problems.filter(word => word !== 'otp' && !isAboutCalls(word));   // `otp` is no reason to do anything

// Why nobody can call with it, in a word for problemText(). None as long as its call program is there: what the app says of that may be a few seconds old.
function noCalls(device) {
  if (callers.some(caller => caller.id === device.id || (caller.model === device.model && !isDevice(caller)))) return '';
  return device.problems.find(isAboutCalls) ?? (canCall(device) ? 'calls_failed' : 'calls_old');
}

export const needHelp = () => paired().some(device => !device.online || !['', OFF].includes(noCalls(device)) || troubles(device).length);
export const isOver = () => code?.ends < Date.now();   // nobody has used the code
export const writing = () => adding && !isOver();

// The paired ones, each with the call program that belongs to it, and those that are here for calls only. `away`: the call program is not connected. `left`: the
// one from before 3.0 that the phone had until the app brought another. Its token is still good.
function all() {
  const list = paired(), old = callers.filter(caller => !isDevice(caller));
  const away = own.filter(({ id }) => !callers.some(caller => caller.id === id)).map(caller => ({ ...caller, own: true, away: true }));
  const known = list.map(device => {
    const caller = callers.find(({ id }) => id === device.id), alone = only(list, device);
    return { ...device, caller: caller ?? (alone && (only(old, device) ?? only(away, device))), left: caller && alone && only(away, device) };
  });
  const others = [...old, ...away].filter(caller => !known.some(device => [device.caller, device.left].includes(caller)));
  return [...known, ...others.map(caller => ({ id: `call ${caller.id} ${caller.own}`, model: caller.model, caller }))];
}

// Whoever has come in with a code, for SMS or for calls.
const withCode = () => [...paired(), ...own];

/** In a word, for the list of settings. */
export function summary() {
  const { length } = all(), off = all().filter(({ paired, online, caller }) => (paired ? !online : caller.away)).length;
  return !data.ready ? '' : !length ? '还没有连接' : off ? `${off} 台不在线` : `${length} 台`;
}

export function add() {
  if (!adding) $('phoneNews').parentNode.scrollTop = 0;   // the code stands above the phones
  adding = true;
  said = '';
  code = null;
  askCode();
}

export function leave() {
  adding = false;
  code = null;
  said = '';
  clearInterval(ticker);
}

function askCode() {
  if (!host.send({ type: 'device.code' })) said = '现在连不上服务器，连上以后会显示配对码。';
  host.changed();
}

export function receive(m) {
  if (m.type === 'hello' || m.type === 'phones') {
    callers = m.phones;
    host.changed();
  }
  if (m.type === 'hello' || m.type === 'devices') {
    for (const [id, on] of wishes) {
      const device = paired().find(one => one.id === id);
      if (device?.telegram !== !on) wishes.delete(id);   // done, or there is no such switch any more
      else if (m.type === 'hello') host.send({ type: 'device.telegram', id, on });   // it may have got lost with the connection, and twice does no harm
    }
  }
  if (m.type === 'hello' || m.type === 'callers') own = m.callers;
  if (!adding) return;
  if (m.type === 'device.code') {
    code = { digits: m.code, ends: Date.now() + m.seconds * 1000, known: withCode().map(({ id }) => id) };
    said = '';
    clearInterval(ticker);
    ticker = setInterval(host.changed, 1000);
  } else if (m.type === 'hello' || m.type === 'devices' || m.type === 'callers') {
    // The message that says `paired` is lost if this page was asleep: then a phone that was not there before tells it. Nobody says it of a call program.
    const device = data.devices.find(({ id }) => id === m.paired) ?? (code && withCode().find(({ id }) => !code.known.includes(id)));
    if (device) {
      leave();
      said = `已连接：${device.model || '手机'}`;
    } else if (m.type === 'hello' && !code) return askCode();
  } else return;
  host.changed();
}

export function draw() {
  const list = all(), left = code ? Math.ceil((code.ends - Date.now()) / 1000) : 0;
  $('addPhone').hidden = adding;
  $('adding').hidden = !adding;
  put($('phoneNews'), said);
  $('pairCode').hidden = !code;
  $('pairCode').classList.toggle('old', left <= 0);
  if (code) for (const [i, half] of [code.digits.slice(0, 4), code.digits.slice(4)].entries()) put($('pairCode').children[i], half);
  put($('pairLeft'), code ? leftText(left) : '');
  $('newCode').hidden = !code || left > 0;
  if (left <= 0) clearInterval(ticker);
  put($('noPhones'), !data.ready || adding || list.length ? '' : '还没有连接手机。');
  keep($('phoneList'), list, device => device.id, device => (device.paired ? card(device) : callCard(device)), (item, device) => {
    put(item.querySelector('h2'), device.model || '手机');
    if (device.paired) fillCard(item, device);
    else put(item.children[1], device.caller.away ? '拨号程序没有连上，不能用它打电话。请在那台手机上安装 3.0 或更高版本的“通信中转”，连接网页，再开启“打电话”。不再用它的话，请移除。'
      : '可以用它打电话。它的短信还没有连接，要连接请点右上角的“添加手机”。');
    const test = item.lastChild;
    test.hidden = !device.caller || device.caller.away || host.inCall();
    test.onclick = () => host.test(device.caller.id);
  });
}

// Before 3.0 a phone has one id for calls and another for SMS. Its name tells that it is the same one, unless a second one is called like that.
function only(list, { model }) {
  const fits = list.filter(one => one.model === model);
  return fits.length === 1 ? fits[0] : undefined;
}

// For the corner of a card. `note` says what goes with the phone: its call program as well, unless that has the token that all can use.
function remover({ id, model }, note) {
  const remove = button('plain', '移除'), now = () => all().find(one => one.id === id) ?? {};
  note.hidden = true;
  note.role = 'status';
  remove.ariaLabel = `移除 ${model || '手机'}`;
  twice(remove, '确定移除？', () => {
    const { paired, caller, left } = now(), tokens = [caller, left].filter(one => one?.own && one.id !== id);   // besides that of the phone
    if ((paired && !host.send({ type: 'device.remove', id })) || tokens.some(one => !host.send({ type: 'caller.remove', id: one.id }))) failed('现在连不上服务器，没有移除。');
  }, on => {
    const device = now(), calls = device.caller?.own || (canCall(device) && !device.problems.includes(OFF));   // also while the phone is away
    const clients = device.share?.clients.length ? '用它上网的设备也会断开，以后要重新添加。' : '';
    warn(note, !on ? '' : !device.paired ? '移除后不能再用它打电话，打给它的电话也不会提醒你。'
      : `${calls ? '移除后收不到它的新短信，也不能再用它打电话。已有的短信还在。' : '移除后收不到它的新短信，已有的短信还在。'}${clients}`);
  });
  return remove;
}

// One that is here for calls only.
function callCard(phone) {
  const item = make('li'), head = make('header'), note = make('p', 'dim');
  head.append(make('h2'));
  if (phone.caller.own) head.append(remover(phone, note));
  item.append(head, make('p', 'dim'), note, button('plain', '回声测试'));
  return item;
}

function failed(text) {
  said = text;
  $('phoneNews').parentNode.scrollTop = 0;   // it stands above the phones
  host.changed();
}

function card(device) {
  const item = make('li'), note = make('p', 'dim'), remove = remover(device, note);
  const head = make('header'), telegram = make('label', 'toggle'), text = make('span', '', '转发到 Telegram'), box = make('input');
  head.append(make('h2'), remove);
  box.type = 'checkbox';
  box.setAttribute('role', 'switch');
  box.onchange = () => {
    const on = box.checked;
    if (!host.send({ type: 'device.telegram', id: device.id, on })) return failed('现在连不上服务器，没有切换。');
    wishes.set(device.id, on);
    said = '';
    host.changed();
  };
  text.append(make('small'));
  telegram.append(text, box);
  item.append(head, make('p', 'status'), note, make('ul', 'numbers'), make('ul', 'problems'), make('p', 'dim'), make('p', 'dim'), telegram, button('plain', '回声测试'));
  return item;
}

function fillCard(item, device) {
  const [, status, , numbers, problems, off, codes, telegram] = item.children, word = device.online ? noCalls(device) : '';
  put(status, device.online ? '在线' : device.seenAt ? `不在线，上次联系 ${moment(device.seenAt)}` : '不在线');
  status.dataset.look = device.online ? 'on' : 'off';
  const lines = device.lines.filter(line => line.active);
  keep(numbers, lines.length ? lines : [{ id: 0 }], line => line.id, () => make('li'), (li, line) => put(li, !line.id ? '没有读到 SIM 卡'
    : [`卡 ${line.slot + 1}`, line.carrier || line.name, line.number ? pretty(line.number) : '手机不知道这张卡的号码'].filter(Boolean).join(' · ')));
  const help = [...(device.online ? [] : [AWAY]), ...[word, ...troubles(device)].filter(one => one && one !== OFF).map(problemText)];
  keep(problems, help, text => text, () => make('li', 'notice'), put);
  put(off, word === OFF ? problemText(OFF) : '');
  put(codes, device.problems.includes('otp') ? problemText('otp') : '');
  const [text, box] = telegram.children, on = wishes.get(device.id) ?? device.telegram, waits = wishes.has(device.id) || device.telegramWaits;
  telegram.hidden = on == null;   // a server that has gone back to an older version says nothing of it
  box.checked = on;
  put(text.lastChild, waits && !device.online ? '手机不在线，等它回来就切换' : waits ? '正在切换…' : on ? '已打开，新短信也发到 Telegram' : '已关闭，新短信只发到网页');
}

$('addPhone').addEventListener('click', add);
$('newCode').addEventListener('click', add);
$('noCode').addEventListener('click', () => {
  leave();
  host.changed();
});
$('copyOrigin').addEventListener('click', event => copy(event.currentTarget, location.origin));
