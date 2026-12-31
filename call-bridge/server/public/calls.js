// The last calls, on the dialler. The server keeps them, so they are the same on every device.
import { becameText, kindText, missedOne, nameOf } from './text.js';
import { moment, when } from './smstext.js';
import * as views from './views.js';
import { inApp, tell, unread } from './host.js';
import { $, count, keep, put, twice } from './dom.js';

let host = {};      // send(message) -> boolean, dial(number), several(): the owner has more than one number, say(text)
let calls = null;   // newest first, as the server last said. null: it has not said anything yet
let missed = 0;     // how many missed ones the owner has not seen
let told = false;   // the server has been told since that they are seen
let upTo = 0;       // what comes between the two taps has not been asked about
let inView = false; // the list itself: on a phone it begins behind the tabs, below the keys
let due = 0;

try { localStorage.removeItem('recent'); } catch { /* storage switched off */ }   // the list of an older page

export function start(on) {
  host = on;
  views.watch(() => {
    keepList();
    draw();
  });
  new IntersectionObserver(all => {
    inView = all.at(-1).isIntersecting;
    draw();
  }, { rootMargin: '0px 0px -120px' }).observe($('recentList'));
  // The number there is about them. Without one it leads back up to the keys, like the open tab of any app on the iPhone.
  $('toPhone').addEventListener('click', () => { if (missed) $('recent').scrollIntoView(); else scrollTo(0, 0); });
  setInterval(draw, 20_000);   // 14:02 becomes 昨天 14:02
}

export function receive(m) {
  if (m.type === 'hello' || m.type === 'calls') {
    ({ calls, missed } = m);
    told = false;
    if (inApp) announce(m.type === 'hello');
  } else if (m.type !== 'phones') return;   // that one tells how many numbers there are
  draw();
}

const newest = () => Math.max(...calls.map(({ seq }) => seq));
const looking = () => views.shown() === 'dial' && views.place().tab === 'phone' && views.looking();   // while the page loads, the dialler stands in for any tab

// As with the SMS, see smsview.js, but one by one: what was no missed call can still turn into one. `away`: there was no connection, and
// then the last one from each number is enough.
function announce(away) {
  const known = JSON.parse(localStorage.getItem('calls.told')), all = calls.filter(missedOne).sort((a, b) => b.seq - a.seq);
  const news = known ? all.filter(({ seq }) => !known.includes(seq)).slice(0, missed) : [];   // the first list of all is old
  const some = away ? news.filter(({ number }, i) => news.findIndex(one => one.number === number) === i) : news;
  localStorage.setItem('calls.told', JSON.stringify(all.map(({ seq }) => seq)));
  if (some.length && !looking()) tell('missed', some.map(({ seq, number, line }) => ({ id: String(seq), who: nameOf(number), line })));
  unread('calls', missed);
  tell('missedSeen', !missed);
}

function draw() {
  due ||= requestAnimationFrame(() => {
    due = 0;
    const list = calls ?? [], several = host.several() || new Set(list.map(({ line }) => line)).size > 1;
    count($('missed'), missed);
    $('toPhone').ariaLabel = missed ? `电话，${missed} 个未接来电` : '电话';
    $('recent').hidden = !list.length;
    $('dial').classList.toggle('no-calls', calls?.length === 0);
    keep($('recentList'), list, ({ seq }) => seq, () => $('callRow').content.firstElementChild.cloneNode(true), (item, call) => fill(item.firstElementChild, call, several && call.line));
    if (missed && !told && inView && looking()) told = host.send({ type: 'calls.seen', upTo: newest() });
  });
}

function fill(row, call, line) {
  const { dir, number, at } = call, [symbol, who, time, what] = row.children, isMissed = missedOne(call), became = becameText(call);
  symbol.firstElementChild.setAttribute('href', `#i-call-${dir}`);
  row.classList.toggle('missed', isMissed);
  row.disabled = !number;
  row.onclick = () => host.dial(number);
  put(who, nameOf(number));
  put(time, when(at) === '昨天' ? moment(at) : when(at));   // beside a longer date there is no room for it
  put(what, [became, line].filter(Boolean).join(' · '));
  row.ariaLabel = [kindText(call), nameOf(number), !isMissed && became, line, moment(at)].filter(Boolean).join('，');
}

const keepList = twice($('clear'), '确定清空？', () => {
  if (!host.send({ type: 'calls.clear', upTo })) host.say('现在连不上服务器，没有清空。');
}, on => { if (on) upTo = newest(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) draw(); });
addEventListener('focus', draw);
