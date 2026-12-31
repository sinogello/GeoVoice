// The users, one of the settings. Only the admin has it: only they add somebody, and hand out the tickets.
import { moment } from './smstext.js';
import { $, button, copy, keep, make, put, putTicket, say, twice, warn } from './dom.js';

const ADMIN = 1;
const WAIT = 20_000;   // long enough for another connection, see request() in app.js

let host = {};         // send(message) -> boolean, changed()
let users = null;      // as the server last said. null: this is not the admin
let adding = false;
let managing = 0;      // the one whose name can be changed now, and so on
let asked = null;      // the message that the server has not answered yet
let known = [];        // the users there were when one more was asked for
let given = null;      // the ticket that the server has answered with: { id, ticket, seconds, again, user: who has it, as they were then }
let timer = 0;
let said = '';

export function start(on) { host = on; }

export const writing = () => adding || !!given || !!document.activeElement?.closest('#userList form');
/** In a word, for the list of settings. null: there is no such thing. */
export const summary = () => (users ? `${users.length} 人` : null);

export function leave() {
  adding = false;
  managing = 0;
  given = null;
  $('userName').value = said = '';
}

function ask(message) {
  said = '';
  given = null;
  if (host.send(message)) {
    asked = message;
    timer = setTimeout(answered, WAIT, '服务器没有回应，请再试一次。');
  } else said = '现在连不上服务器，请稍后再试。';
  host.changed();
}

function answered(text) {
  asked = null;
  clearTimeout(timer);
  said = text;
  host.changed();
}

function send(message, failed) {
  said = host.send(message) ? '' : `现在连不上服务器，${failed}。`;
  host.changed();
}

export function receive(m) {
  if (m.type === 'hello' || m.type === 'users') {
    users = m.users;
    if (m.type === 'hello' && asked) {
      // It may have got lost with the connection, or only its answer: then the user is there already and needs another ticket. Nobody is added twice.
      const id = asked.id ?? users?.find(one => one.name === asked.name && !known.includes(one.id))?.id;
      if (id) host.send({ type: 'user.ticket', id });
      else answered('断线了，没有添加。请再点一次“添加”。');
    }
    const holder = users?.find(({ id }) => id === given?.id);
    if (given && holder?.ticketUntil !== given.user.ticketUntil) {   // used, or a later one has taken its place
      said = holder?.logins > given.user.logins ? `“${holder.name}”已经登录。` : '';
      given = null;
    }
  } else if (m.type === 'user.ticket') {
    given = { ...m, again: asked?.type === 'user.ticket', user: users.find(({ id }) => id === m.id) };
    answered('');
    adding = false;
    $('userName').value = '';
  } else return;
  host.changed();
}

const days = ({ seconds }) => Math.round(seconds / 86400);

export function draw() {
  $('addUser').hidden = adding;
  $('userForm').hidden = !adding;
  $('userSet').disabled = !!asked;
  put($('userSet'), asked?.name ? '正在添加…' : '添加');
  $('userCard').hidden = !given;
  put($('userTicketFor'), !given ? '' : given.id === ADMIN ? '给你自己的登录码：' : `给“${given.user.name}”的登录码：`);
  put($('userTicketIs'), !given ? '' : `${days(given)} 天内有效，只能用一次。登录码只显示这一次，请现在就`
    + (given.id === ADMIN ? '存好：要重新登录，手边又没有登录着的设备时，就用它。以后再生成别的登录码，点“添加设备”也算，它就作废。'
      : `发给对方。${given.again ? '以前发的如果还没有用，就不能再用了；已经登录的设备不受影响。' : ''}`));
  say($('userTicket'), given?.ticket ?? '', putTicket);
  say($('userNews'), said);
  keep($('userList'), users ?? [], user => user.id, createCard, fillCard);
}

function createCard({ id }) {
  const item = make('li'), head = make('header'), form = make('form'), field = make('input'), tools = make('div', 'todo'), notes = [make('p', 'notice'), make('p', 'notice')];
  const user = () => users.find(one => one.id === id), lock = button('plain', '停用'), remove = button('plain', '移除');
  Object.assign(field, { type: 'text', maxLength: 30, autocomplete: 'off', enterKeyHint: 'done', ariaLabel: '名字' });
  form.append(field, make('button', 'plain', '改名'));
  form.onsubmit = event => {
    event.preventDefault();
    const name = field.value.trim();
    if (!name) return;
    managing = 0;
    if (name !== user().name) send({ type: 'user.name', id, name }, '没有改名');
    host.changed();
  };
  twice(lock, '确定停用？', () => send({ type: 'user.lock', id }, '没有停用'),
    on => warn(notes[0], !on ? '' : `${user().logins ? '登录的设备马上全部退出，' : ''}还没有用的登录码作废，Bark 推送也关掉。短信和手机都还在，重新发登录码就能接着用。${user().logins ? '停用以后才能移除。' : ''}`));
  twice(remove, '确定移除？', () => send({ type: 'user.remove', id }, '没有移除'),
    on => warn(notes[1], on ? `“${user().name}”的短信、通话记录和手机会全部删掉，永远找不回来。` : ''));
  for (const note of notes) note.role = 'status';
  tools.append(lock, remove);
  head.append(make('h2'), button('plain', '', () => {
    managing = managing === id ? 0 : id;
    field.value = user().name;
    host.changed();
    requestAnimationFrame(() => item.scrollIntoView({ block: 'nearest' }));   // after draw(): what has come up can be below the edge
  }));
  item.append(head, ...[1, 2, 3].map(() => make('p', 'dim')), button('plain', '', () => ask({ type: 'user.ticket', id })), form, tools, ...notes);
  return item;
}

function fillCard(item, { id, name, logins, phones, seenAt, ticketUntil }) {
  const [head, has, seen, unused, another, form, tools] = item.children, open = managing === id, isAdmin = id === ADMIN;
  put(head.firstChild, name);
  put(head.lastChild, open ? '收起' : isAdmin ? '改名' : '管理');
  put(has, [isAdmin && name !== '管理员' && '管理员', `${logins} 台设备登录`, `${phones} 台手机`].filter(Boolean).join(' · '));
  put(seen, seenAt ? `上次使用 ${moment(seenAt)}` : '还没有登录过');
  put(unused, ticketUntil > Date.now() ? `有一个登录码还没有用，${moment(ticketUntil)} 前有效` : '');
  another.disabled = !!asked;
  put(another, asked?.id === id ? '正在生成…' : isAdmin ? '新登录码' : '重新发登录码');
  for (const one of [head.lastChild, another]) one.ariaLabel = `${one.textContent} ${name}`;   // for who only hears them, one after another
  form.hidden = !open;
  tools.hidden = !open || isAdmin;
  tools.firstChild.hidden = !logins && !ticketUntil;
  tools.lastChild.hidden = !!logins;   // the server does it only then
}

$('addUser').addEventListener('click', () => {
  leave();
  adding = true;
  $('userForm').hidden = false;   // now, not with the next frame: the field gets the focus inside the tap
  $('userName').focus();
  host.changed();
});
$('noUser').addEventListener('click', () => {
  leave();
  host.changed();
});
$('userForm').addEventListener('submit', event => {
  event.preventDefault();
  const name = $('userName').value.trim();
  if (!name || asked) return;
  known = users.map(({ id }) => id);
  ask({ type: 'user.add', name });
});
$('copyUserTicket').addEventListener('click', event => copy(event.currentTarget, `GeoVoice：${location.origin}\n登录码：${given.ticket}\n`
  + `请用 Safari 或 Chrome 打开上面的网址，不要在微信里打开，然后输入登录码登录。登录码 ${days(given)} 天内有效，只能用一次。`));
