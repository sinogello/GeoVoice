// Bark, the app through which the iPhone rings: one of the settings.
import { $, put, twice } from './dom.js';

const WAIT = 30_000;   // the server gives Apple up to 18 s

let host = {};         // send(message) -> boolean, changed()
let bark = null;       // { on, tail, loud, state } as the server last said. null: it cannot do it
let asked = null;      // the message that the server has not answered yet
let timer = 0;
let tried = false;     // the last word of the server is about a notification sent to try it
let said = '';

export function start(on) { host = on; }

export const isOn = () => !!bark?.on;
export const needHelp = () => isOn() && bark.state === 'token';
export const writing = () => !!$('barkToken').value;
/** In a word, for the list of settings. null: there is no such thing. */
export const summary = () => (!bark ? null : !bark.on ? '没有开通' : ['', 'ok'].includes(bark.state) ? '已开通' : bark.state === 'token' ? '已失效' : '上一条没有送出');

export function leave() {
  $('barkToken').value = said = '';
  tried = false;
  keepBark();
}

function ask(message) {
  said = '';
  tried = false;
  if (host.send(message)) {
    asked = message;
    timer = setTimeout(() => {
      asked = null;
      said = '服务器没有回应，请再试一次。';
      host.changed();
    }, WAIT);
  } else said = '现在连不上服务器，请稍后再试。';
  host.changed();
}

function answered() {
  asked = null;
  clearTimeout(timer);
}

export function receive(m) {
  if (m.type === 'hello') {
    bark = m.bark ?? null;
    if (asked) host.send(asked);   // it may have got lost with the connection, and twice does no harm
  } else if (m.type === 'bark') {
    bark = m;
    if (asked?.token) {
      $('barkToken').value = '';
      if (m.state === 'token') said = '还是原来那个 Device Token，苹果上次说它已经失效。点“发一条试试”，看看它是不是又能用了。';
    }
    tried ||= asked?.type === 'bark.test';
    answered();
  } else return;
  host.changed();
}

const STATE = {
  '': [tail => `已开通，尾号 ${tail}，还没有发过通知`, 'wait'],
  ok: [tail => `已开通，尾号 ${tail}`, 'on'],
  token: [tail => `iPhone 不会响：Device Token（尾号 ${tail}）失效了`, 'off'],
  refused: [tail => `已开通，尾号 ${tail}，但上一条通知没有送出`, 'off'],
};
STATE.unreachable = STATE.refused;
const TODO = {
  token: '多半是 Bark 重新安装过，或者换了 iPhone。请在 Bark 的“设置”里再点一次 Device Token，粘贴到这里。',
  refused: '苹果没有收下。请过一会儿再试；一直这样的话，是服务器上 Bark 的密钥不能用了。',
  unreachable: '服务器连不上苹果，来电时 iPhone 可能不响。下一条通知会再试。',
};
const SENT = '已发出，iPhone 上应该马上会收到。没有收到的话，看看系统设置里 Bark 的通知有没有打开。换过 iPhone，或者重装过 Bark 的话，先点“停用”，再粘贴新的 Device Token。';

export function draw() {
  $('barkCard').hidden = !bark;
  $('barkOff').hidden = !bark?.on;
  if (!bark) return;
  const { on, tail, loud, state } = bark, [text, look] = STATE[state] ?? STATE.refused;
  for (const id of ['barkIs', 'barkTry', 'barkLoudRow']) $(id).hidden = !on;
  $('barkSteps').hidden = on;
  $('barkForm').hidden = on && state !== 'token';
  put($('barkText'), text(tail));
  $('barkIs').dataset.look = look;
  put($('barkSet'), asked?.token ? '正在开通…' : '开通');
  put($('barkTest'), asked?.type === 'bark.test' ? '正在发送…' : '发一条试试');
  $('barkTest').className = state ? 'plain' : 'wide';
  $('barkLoud').checked = asked?.loud ?? loud;
  for (const id of ['barkOff', 'barkSet', 'barkTest', 'barkLoud']) $(id).disabled = !!asked;
  for (const [id, words] of [['barkTodo', on ? TODO[state] : ''], ['barkSaid', said || (tried && state === 'ok' ? SENT : '')]]) {
    const isNew = words && words !== $(id).textContent;
    put($(id), words ?? '');
    if (isNew && (said || tried)) $(id).scrollIntoView({ block: 'nearest' });   // the answer to a tap
  }
}

// Copied with spaces, in capitals or in angle brackets it is still the same.
const clean = text => text.toLowerCase().replace(/[\s<>"'“”\u200b-\u200f\u2060\ufeff]/g, '');

function wrong({ length }, isHex) {
  return !length ? '请先粘贴 Device Token。'
    : !isHex ? '这不是 Device Token，它只有数字和字母 a 到 f。请在 Bark 的“设置”里点 Device Token，不是首页上的网址。'
    : length < 64 ? `没有复制全：Device Token 有 64 位，这里只有 ${length} 位。请再复制一次。`
    : length > 64 ? `Device Token 有 64 位，这里有 ${length} 位，可能粘贴了两次。请清空，再粘贴一次。` : '';
}

$('barkForm').addEventListener('submit', event => {
  event.preventDefault();
  if (asked) return;
  const token = clean($('barkToken').value), problem = wrong(token, /^[0-9a-f]*$/.test(token));
  if (!problem) return ask({ type: 'bark.set', token, loud: bark.loud });
  said = problem;
  host.changed();
});
$('barkTest').addEventListener('click', () => ask({ type: 'bark.test' }));
$('barkLoud').addEventListener('change', () => ask({ type: 'bark.set', loud: $('barkLoud').checked }));
const keepBark = twice($('barkOff'), '确定停用？', () => ask({ type: 'bark.off' }), on => { $('barkNote').hidden = !on; });
