// The devices that are logged in, one of the settings, and how one is added.
import { leftText, moment } from './smstext.js';
import * as bark from './bark.js';
import { $, button, copy, keep, make, put, putTicket, say, twice, warn } from './dom.js';
import { chip, inApp } from './host.js';

const OLDER = { id: 'older', name: '更新前登录过、之后还没有打开过的设备' };   // nobody knows whether there is any, see "Logging in" in PROTOCOL.md
const KEY = { chip: '密钥在安全芯片里', page: '密钥在浏览器里' };

let host = {};         // send(message) -> boolean, changed()
let logins = null;     // as the server last said, null before its first word
let older = false;
let mine = '';         // the one this page belongs to
let isAdmin = false;
let adding = false;
let ticket = null;     // { text, ends, known: the logins that were there when it came }
let said = '';
let ticker = 0;

export function start(on) {
  host = on;
  put($('address'), location.origin);
}

export const isOver = () => ticket?.ends < Date.now();   // nobody has used the ticket
export const writing = () => adding && !isOver();
/** In a word, for the list of settings. */
export const summary = () => (logins ? `${logins.length} 台` : '');
/** What 退出登录 has to say about it. A device in the list may be one that has lost its cookie, so only one that is in use now counts. */
export const warning = () => (!logins?.length || logins.some(({ id, online }) => online && id !== mine) ? ''
  : `${logins.length === 1 ? '这是最后一台登录的设备，' : '别的设备现在都没有在用。如果它们也打不开了，'}退出后要${isAdmin ? '用电脑才能再登录' : '请管理员再给一个登录码'}。`);

function add() {
  leave();
  adding = true;
  askTicket();
}

export function leave() {
  adding = false;
  ticket = null;
  said = '';
  clearInterval(ticker);
}

function askTicket() {
  if (!host.send({ type: 'login.ticket' })) said = '现在连不上服务器，连上以后会显示登录码。';
  host.changed();
}

export function receive(m) {
  if (m.type === 'hello') {
    mine = m.login;
    isAdmin = !!m.user?.admin;
  }
  if (m.type === 'hello' || m.type === 'logins') {
    ({ logins, older } = m);
    const another = ticket && logins.find(({ id }) => !ticket.known.includes(id));
    if (another) {
      leave();
      said = `已登录：${nameOf(another)}`;
    } else if (m.type === 'hello' && adding && !ticket) return askTicket();
  } else if (m.type === 'login.ticket' && adding) {
    ticket = { text: m.ticket, ends: Date.now() + m.seconds * 1000, known: logins.map(({ id }) => id) };
    said = '';
    clearInterval(ticker);
    ticker = setInterval(host.changed, 1000);
  } else return;
  host.changed();
}

const nameOf = ({ name }) => name || '一台设备';

export function draw() {
  const left = ticket ? Math.ceil((ticket.ends - Date.now()) / 1000) : 0;
  $('addLogin').hidden = adding;
  $('addingLogin').hidden = !adding;
  say($('loginNews'), said);
  putTicket($('loginTicket'), ticket?.text ?? '');
  $('loginTicket').classList.toggle('old', left <= 0);
  put($('loginTicketLeft'), ticket ? leftText(left) : '');
  $('copyLoginTicket').hidden = left <= 0;
  $('newLoginTicket').hidden = !ticket || left > 0;
  if (left <= 0) clearInterval(ticker);
  const list = [...logins ?? []].sort((a, b) => (b.id === mine) - (a.id === mine) || b.madeAt - a.madeAt);
  keep($('loginList'), older ? [...list, OLDER] : list, login => login.id, createCard, fillCard);
}

function createCard({ id, name }) {
  const item = make('li'), head = make('header'), remove = button('plain', '移除');
  const note = make('p', 'dim'), after = id === OLDER.id ? '移除后，这些设备要用新的登录码才能再登录。' : '移除后，那台设备马上退出登录，要用新的登录码才能再登录。';
  note.hidden = true;
  note.role = 'status';
  remove.ariaLabel = `移除 ${nameOf({ name })}`;
  twice(remove, '确定移除？', () => {
    said = !host.send({ type: 'login.end', id }) ? '现在连不上服务器，没有移除。'
      : `如果列表里还有不认识的设备，也请移除。${!bark.isOn() ? '' : name.startsWith('iPhone') ? '那部 iPhone 以后不用了的话，还要到“Bark 推送”里停用，不然通知会继续发给它。'
        : '设备丢了的话，再到“Bark 推送”里点“发一条试试”：你的 iPhone 没有响，就停用，重新开通。'}`;
    host.changed();
  }, on => warn(note, on ? after : ''));
  head.append(make('h2'), id === mine ? make('span', 'here', '这台设备') : remove);   // from this one 退出登录 leads out
  item.append(head, make('p', 'status'), note, make('p', 'dim'));
  return item;
}

function fillCard(item, login) {
  const [head, status, , added] = item.children;
  put(head.firstChild, nameOf(login));
  status.hidden = login === OLDER;
  if (login === OLDER) return;
  put(status, login.online ? '在用' : `上次使用 ${moment(login.seenAt)}`);
  status.dataset.look = login.online ? 'on' : 'idle';
  put(added, `添加于 ${moment(login.madeAt)} · ${KEY[login.key] ?? `还没有自己的密钥${login.id === mine && inApp && !chip ? '，更新 App 后会有' : ''}`}`);
}

$('addLogin').addEventListener('click', add);
$('newLoginTicket').addEventListener('click', add);
$('noLoginTicket').addEventListener('click', () => {
  leave();
  host.changed();
});
$('copyLoginTicket').addEventListener('click', event => copy(event.currentTarget, `GeoVoice：${location.origin}\n登录码：${ticket.text}`));
