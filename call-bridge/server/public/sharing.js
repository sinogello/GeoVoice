// Mobile data for other devices, one of the settings: how it is with each phone, how much has been used, and how a device is added.
import { data } from './sms.js';
import { paired } from './phones.js';
import { proxy } from './proxy.js';
import { lineName } from './number.js';
import { choiceText, limitOf, moment, noChoiceText, noShareText, notOpened, shareState, shareWord, sizeText, testedText } from './smstext.js';
import { $, button, copy, keep, make, put, say, twice, warn } from './dom.js';

const WAIT = 20_000;   // long enough for another connection, see request() in app.js
const TEST = 30_000;   // the server gives the phone up to 25 s
const UNREACHED = '现在连不上服务器，请稍后再试。', NO_ANSWER = '服务器没有回应，请再试一次。';

let host = {};         // send(message) -> boolean, inCall(), changed()
let server = null;     // where a device connects to: { host, port }. null: this server does not offer it
let adding = false;
let asked = null;      // the share.add that the server has not answered yet, and `known`: the devices that were there
let timer = 0;
let given = null;      // { id, rows, link }: the proxy for the one that was added, with its secret. It is only here and on the screen
let managing = 0;      // the phone whose limits can be changed now
let test = null;       // the last one: { device, said, result, choice, timer }, the timer as long as it goes on. `choice`: as `before` below, when it was over
let picked = null;     // the number that was chosen here last: { message, before, at }, until the server says something about it. `before`: what it has said of the last one
let said = '';
const wishes = new Map();   // phone -> paused or not, as it was set here, until the server says the same

export function start(on) { host = on; }

const phones = () => (server ? paired().filter(({ share }) => share) : []);
const sharing = () => phones().filter(({ share }) => share.on);   // only they can get another device
const clients = () => phones().flatMap(({ share }) => share.clients);

export const writing = () => adding || !!given || !!test?.timer || !!document.activeElement?.closest('#shareList form');
/** In a word, for the list of settings. null: there is no such thing. */
export const summary = () => (server ? shareWord(phones()) : null);

export function leave() {
  for (const one of [timer, test?.timer]) clearTimeout(one);
  adding = false;
  asked = given = test = null;
  managing = 0;
  $('clientName').value = said = '';
  showGiven();   // nobody draws what is not on screen, and the secret must not stay there
}

function send(message, failed) {
  if (message.type === 'share.set' && message.device === test?.device && !test.timer) test = null;   // what it has shown can be just what is being changed
  const sent = host.send(message);
  said = sent ? '' : `现在连不上服务器，${failed}。`;
  host.changed();
  return sent;
}

function answered(text) {
  asked = null;
  clearTimeout(timer);
  said = text;
}

const choiceOf = device => phones().find(({ id }) => id === device)?.share.choice?.at;

function pick(device, line) {
  const message = { type: 'share.choose', device, line }, before = choiceOf(device);
  picked = send(message, '没有换') ? { message, before, at: Date.now() } : null;   // after that sentence an earlier one must not go out any more either
}

function startTest(device) {
  clearTimeout(test?.timer);
  const sent = host.send({ type: 'share.test', device });
  test = { device, said: sent ? '正在测试，最多要半分钟…' : UNREACHED, timer: sent && setTimeout(endTest, TEST, NO_ANSWER) };
  host.changed();
}

function endTest(text, result) {
  clearTimeout(test.timer);
  test = { ...test, said: text, result, choice: choiceOf(test.device), timer: 0 };
  host.changed();
}

export function receive(m) {
  if (m.type === 'hello') server = m.share ?? null;
  if (m.type === 'hello' || m.type === 'devices') {
    for (const [device, paused] of wishes) {
      const phone = phones().find(({ id }) => id === device);
      if (phone?.share.paused !== !paused) wishes.delete(device);   // done, or there is no such phone any more
      else if (m.type === 'hello') host.send({ type: 'share.set', device, paused });   // it may have got lost with the connection, and twice does no harm
    }
    if (picked && (choiceOf(picked.message.device) !== picked.before || Date.now() - picked.at > 60_000)) picked = null;
    else if (picked && m.type === 'hello') host.send(picked.message);   // as above
    if (given && !clients().some(({ id }) => id === given.id)) leave();   // removed already
    // What a test says is about the SIM from before. And this page may have been away while another one was chosen.
    const choice = phones().find(({ id }) => id === test?.device)?.share.choice;
    if (choice?.state === 'going' || (choice?.state === 'done' && test.result && choice.at !== test.choice)) {
      clearTimeout(test.timer);
      test = null;
    }
    if (m.type === 'hello' && test?.timer) startTest(test.device);   // its answer would have gone to the connection before
    if (m.type === 'hello' && asked) {
      // Nobody is added twice. If only the answer got lost the device is there, but nobody will ever see its secret.
      const there = clients().some(({ id, name }) => name === asked.name && !asked.known.includes(id));
      answered(there ? `断线了，没有收到“${asked.name}”的代理。请在下面移除它，再添加一次。` : '断线了，没有添加。请再点一次“添加”。');
    }
  } else if (m.type === 'share.added') {
    if (!asked) return host.send({ type: 'share.remove', id: m.id });   // given up in the meantime, so nobody has its secret
    const phone = phones().find(({ id }) => id === m.device);
    given = { id: m.id, ...proxy({ ...server, name: phone?.model || '手机', secret: m.secret, udp: phone?.share.udp }) };
    adding = false;
    $('clientName').value = '';
    answered(`“${m.name}”加好了。把下面这个代理填进它的代理软件。密码只显示这一次，离开这里就没有了，请现在存好。`);
  } else if (m.type === 'share.rejected') {
    if (asked) answered(`没有添加：${noShareText(m.reason)}`);
  } else if (m.type === 'share.tested') {
    if (m.device === test?.device) endTest(testedText(m), m);
  } else return;
  host.changed();
}

export function draw() {
  const list = phones(), can = sharing();
  $('shareIs').hidden = !list.length;
  $('addClient').hidden = adding || !!given || !can.length;
  $('clientForm').hidden = !adding || !can.length;
  $('clientPhone').parentNode.hidden = can.length < 2;
  keep($('clientPhone'), can, ({ id }) => id, () => make('option'), (option, { id, model }) => {
    option.value = id;
    put(option, model || '手机');
  });
  $('clientSet').disabled = !!asked;
  put($('clientSet'), asked ? '正在添加…' : '添加');
  showGiven();
  say($('shareNews'), said);
  put($('noShare'), !data.ready || list.length ? '' : server ? '还没有连接手机。请先到“手机”里添加。' : '这个服务器没有打开“共享流量”。');
  keep($('shareList'), list, ({ id }) => id, createCard, fillCard);
}

function showGiven() {
  $('clientCard').hidden = !given;
  keep($('proxy'), given?.rows ?? [], ([name]) => name, ([name]) => {
    const row = make('div');
    row.append(make('dt', '', name), make('dd'));
    return row;
  }, (row, [, value]) => put(row.lastChild, value));
}

function createCard({ id }) {
  const item = make('li'), head = make('header'), used = make('ul', 'used'), tools = make('div', 'todo'), form = make('form'), wrong = make('p', 'notice');
  const tested = make('div', 'tested'), addresses = make('div'), pause = make('label', 'toggle'), text = make('span', '', '暂停共享'), box = make('input');
  const sims = make('div', 'sims'), note = make('p', 'dim'), chosen = make('p', 'notice');
  const limits = () => {
    const { share } = phones().find(phone => phone.id === id);
    return [share.day, share.month];
  };
  const fields = ['每天最多', '每月最多'].map(what => {
    const row = make('li'), bar = make('div'), label = make('label', '', what), field = make('input');
    bar.append(make('i'));
    row.append(make('p'), bar);
    used.append(row);
    Object.assign(field, { type: 'text', inputMode: 'decimal', maxLength: 12, autocomplete: 'off', enterKeyHint: 'done' });
    label.append(field, 'GB');
    form.append(label);
    return field;
  });
  form.append(wrong, make('button', 'plain', '保存'));
  form.onsubmit = event => {
    event.preventDefault();
    const [day, month] = fields.map(field => limitOf(field.value));
    if (!day || !month) return put(wrong, '请填 0.01 到 1000000 之间的数字。');
    managing = 0;
    if (`${[day, month]}` !== `${limits()}`) send({ type: 'share.set', device: id, day, month }, '没有改');
    host.changed();
  };
  for (const what of ['手机流量', '手机的 Wi-Fi']) {
    const one = make('p');
    one.append(make('small', '', what), make('b'));
    addresses.append(one);
  }
  tools.append(button('plain', '', () => startTest(id)), button('plain', '', () => {
    managing = managing === id ? 0 : id;
    fields.forEach((field, i) => { field.value = limits()[i] / 1e9; });
    put(wrong, '');
    host.changed();
    requestAnimationFrame(() => form.scrollIntoView({ block: 'nearest' }));   // after draw(): what has come up can be below the edge
  }));
  box.type = 'checkbox';
  box.setAttribute('role', 'switch');
  box.onchange = () => { if (send({ type: 'share.set', device: id, paused: box.checked }, '没有切换')) wishes.set(id, box.checked); };
  text.append(make('small', '', '暂停以后，哪台设备都不能用它上网'));
  pause.append(text, box);
  tested.append(make('p'), addresses);
  note.hidden = true;
  sims.append(make('div'), note, make('p', 'dim'), chosen);
  wrong.role = tested.role = note.role = chosen.role = 'status';
  head.append(make('h2'));
  item.append(head, make('p', 'status'), make('p', 'notice'), make('p', 'dim'), make('ul', 'numbers'), sims, used, tools, form, tested, make('p', 'notice'), pause, make('ul', 'clients'), make('p', 'dim'));
  return item;
}

const nameOf = line => lineName(line.number, line.carrier || line.name, line.slot);

// The other numbers of the phone that its mobile data could go through, and what has come of the last one that was chosen. `now`: the one it goes through.
function fillSims(sims, { id, lines, share, online, problems }, now) {
  const [choices, note, about, failed] = sims.children, { chooses, choice, udp } = share, there = lines.filter(line => line.active), others = now ? there.filter(line => line !== now) : [];
  const chosen = choice && lines.find(line => line.id === choice.line), isGoing = choice?.state === 'going', noDialler = problems.find(word => word.startsWith('calls_'));
  sims.hidden = !share.on;
  keep(choices, chooses && online && !isGoing && !noDialler ? others : [], line => `${line.id} ${nameOf(line)}`, line => {
    const choose = button('plain', `改用 ${nameOf(line)} 上网`);
    twice(choose, `确定改用 ${nameOf(line)}？`, () => pick(id, line.id),
      on => warn(note, on ? '整台手机上网都会改用这个号码，不只是共享。正在用的连接会断开，要重新连。新号码上不了网的话，手机会自动换回来。手机没连 Wi-Fi 时，在网页上打电话多半也只能用这个号码。' : ''), 20_000);   // that is a lot to read
    return choose;
  }, () => {});
  if (!choices.firstChild) warn(note, '');   // another page was faster
  const done = choice?.state === 'done' && chosen && choiceText(choice, nameOf(chosen));
  // Why there is no button. `udp` is null as long as the phone has not said anything since the start of the server: then nobody knows what it can do.
  const why = chooses ? others.length && noDialler : udp !== null && there.length > 1 && 'old';
  put(about, isGoing && chosen ? `正在换成 ${nameOf(chosen)}，要先试一下它能不能上网，最多要 3 分钟。` : done || (why ? noChoiceText(why) : ''));
  put(failed, choice?.state === 'failed' && chosen && chosen !== now ? choiceText(choice, nameOf(chosen)) : '');   // it can have been changed at the phone since
}

function fillCard(item, device) {
  const { id, lines, share } = device, name = device.model || '手机', [word, look, text, todo] = shareState(device), line = lines.find(({ sub, active }) => active && sub === share.sim);
  const [head, status, wrong, hint, numbers, sims, used, tools, form, tested, last, pause, list, none] = item.children;
  put(head.firstChild, name);
  put(status, text);
  status.dataset.look = look;
  put(wrong, look === 'off' ? todo : '');
  put(hint, look === 'off' ? '' : todo);
  for (const part of [numbers, used, tools, pause]) part.hidden = !share.on;
  if (word === 'choosing') numbers.hidden = true;   // the phone can have the new one already, and still go back
  form.hidden = !share.on || managing !== id;
  keep(numbers, [share.address && `网站看到的地址：${share.address}`, line && `上网的号码：${nameOf(line)}`].filter(Boolean), text => text, () => make('li'), put);
  fillSims(sims, device, line);
  for (const [i, [when, bytes, most]] of [['今天', share.usedDay, share.day], ['这个月', share.usedMonth, share.month]].entries()) {
    const [amount, bar] = used.children[i].children;
    put(amount, `${when}用了 ${sizeText(bytes)}，最多 ${sizeText(most)}`);
    bar.classList.toggle('full', bytes >= most);
    bar.firstChild.style.width = `${Math.min(100, 100 * bytes / most)}%`;
  }
  const mine = test?.device === id ? test : {}, { address, wifi, via } = mine.result ?? {}, [trial, limits] = tools.children, [outcome, addresses] = tested.children;
  trial.hidden = host.inCall();
  trial.disabled = !!test?.timer || word === 'choosing';
  put(trial, mine.timer ? '正在测试…' : '测试');
  put(limits, managing === id ? '收起' : '改上限');
  for (const one of [trial, limits]) one.ariaLabel = `${one.textContent} ${name}`;   // for who only hears them, one after another
  put(outcome, mine.said ?? '');
  addresses.hidden = !mine.result || !!mine.result.why;   // after a failure they are only the last ones known, and would look like a proof
  put(addresses.firstChild.lastChild, address || '不知道');
  put(addresses.lastChild.lastChild, via === 'mobile' ? '没有' : wifi || '不知道');
  put(last, share.on && share.failed ? notOpened(share.failed, share.clients.find(client => client.id === share.failed.client)?.name) : '');
  pause.lastChild.checked = wishes.get(id) ?? share.paused;
  keep(list, share.clients, client => client.id, createClient, fillClient);
  put(none, share.on && !share.clients.length ? '还没有设备用它上网。要添加，请点右上角的“添加设备”。' : '');
}

function createClient({ id, name }) {
  const item = make('li'), head = make('header'), remove = button('plain', '移除'), note = make('p', 'dim');
  note.hidden = true;
  note.role = 'status';
  remove.ariaLabel = `移除 ${name}`;
  twice(remove, '确定移除？', () => send({ type: 'share.remove', id }, '没有移除'), on => warn(note, on ? '移除以后，它马上断开，不能再用这台手机上网。它用掉的流量仍然算数。' : ''));
  head.append(make('h3', '', name), remove);
  item.append(head, make('p', 'dim'), note);
  return item;
}

const fillClient = (item, { used, usedDay, usedMonth }) => put(item.children[1],
  [usedDay && `今天 ${sizeText(usedDay)}`, usedMonth && `这个月 ${sizeText(usedMonth)}`, used ? `上次使用 ${moment(used)}` : '还没有用过'].filter(Boolean).join(' · '));

$('addClient').addEventListener('click', () => {
  leave();
  adding = true;
  $('clientForm').hidden = false;   // now, not with the next frame: the field gets the focus inside the tap
  $('clientName').focus();
  host.changed();
});
for (const id of ['noClient', 'doneClient']) $(id).addEventListener('click', () => {
  leave();
  host.changed();
});
$('clientForm').addEventListener('submit', event => {
  event.preventDefault();
  const name = $('clientName').value.trim(), phone = sharing().find(({ id }) => String(id) === $('clientPhone').value);
  if (!name || !phone || asked) return;
  const message = { type: 'share.add', device: phone.id, name };
  said = host.send(message) ? '' : UNREACHED;
  if (!said) {
    asked = { ...message, known: clients().map(({ id }) => id) };
    timer = setTimeout(() => {
      answered(NO_ANSWER);
      host.changed();
    }, WAIT);
  }
  host.changed();
});
$('copyLink').addEventListener('click', () => copy($('copyLink'), given.link));
$('copyProxy').addEventListener('click', () => copy($('copyProxy'), given.rows.map(row => row.join('：')).join('\n')));
