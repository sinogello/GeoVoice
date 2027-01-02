// The settings: a list with the phones, their mobile data, the notifications on the iPhone, who can come in and the way out, and the one that was chosen in it.
import * as phones from './phones.js';
import * as sharing from './sharing.js';
import * as bark from './bark.js';
import * as logins from './logins.js';
import * as users from './users.js';
import * as views from './views.js';
import { ask, setsServer } from './host.js';
import { $, put, twice } from './dom.js';

const PARTS = [['phones', phones, $('toPhones')], ['sharing', sharing, $('toSharing')], ['bark', bark, $('toBark')], ['logins', logins, $('toLogins')], ['users', users, $('toUsers')]];

let host = {};      // send(message) -> boolean, inCall(), test(phone), logout() -> whether it has worked
let item = null;    // which one is on screen: the name of a part, or '' (only the list). null: the settings are not
let due = 0;
let saying = 0;      // the timer of what stands beside the way out

export function start(on) {
  host = on;
  for (const [, part] of PARTS) part.start({ ...on, changed: draw });
  views.watch(moved);
  setInterval(draw, 20_000);   // when a phone was last there: today becomes yesterday
}

export function receive(m) {
  for (const [, part] of PARTS) part.receive(m);
  draw();
}

/** Loading the page again would disturb. */
export const writing = () => PARTS.some(([, part]) => part.writing());

export function addPhone() {
  views.choose('phones');
  phones.add();
}

function moved(place) {
  const was = item;
  item = views.shown() !== 'settings' ? null : place.item || (views.wide.matches ? 'phones' : '');   // beside the list there is always one
  $('items').hidden = !!item;
  for (const [name, part] of PARTS) {
    $(name).hidden = item !== name;
    // What is written stays for a look at another tab, and a code or a key for as long as it is good. Not the Device Token.
    if (item === null ? was !== null && (part === bark || !part.writing()) : item !== name || part.isOver?.()) part.leave();
  }
  // In a wide window the way out stands in the bar, below the settings. The low tabs of a phone have no room for it: there it comes last in the list.
  const home = views.wide.matches ? $('tabs') : $('items').lastElementChild;
  if ($('logout').parentNode !== home) home.append($('logout'), $('logoutSaid'));
  keepLogout();
  draw();
}

function draw() {
  due ||= requestAnimationFrame(() => {
    due = 0;
    $('help').hidden = !phones.needHelp() && !bark.needHelp();
    $('logout').disabled = $('toServer').disabled = host.inCall();
    if (item === null) return;
    for (const [name, part, row] of PARTS) {
      const dot = row.querySelector('.dot'), text = part.summary();
      row.parentNode.hidden = text === null;
      row.ariaCurrent = item === name ? 'true' : null;
      if (dot) dot.hidden = !part.needHelp();
      put(row.lastElementChild, text ?? '');
      if (item === name) part.draw();
    }
  });
}

for (const [name, , row] of PARTS) row.addEventListener('click', () => views.choose(name));
$('toServer').addEventListener('click', () => ask('server'));   // the app has a window for it
$('toServer').parentNode.hidden = !setsServer;
put($('toServer').lastChild, location.host.replace(/[.:]/g, '\u200b$&'));   // a long one may wrap there
// The keyboard leaves half of the screen, see fit() in views.js, and Safari has looked for the field where it was before that.
visualViewport.addEventListener('resize', () => document.activeElement?.closest('#settings [type=text]')?.scrollIntoView({ block: 'center' }));

function say(text) {
  clearTimeout(saying);
  put($('logoutSaid'), text);
  if (!text) return;
  $('logoutSaid').scrollIntoView({ block: 'nearest' });
  saying = setTimeout(say, 6000, '');
}
const keepLogout = twice($('logout'), '确定退出？', async () => say(await host.logout() ? '' : '现在连不上服务器，没有退出。'), asking => {
  say(asking ? logins.warning() : '');
  if (asking) $('logout').focus();   // Enter answers it, and does not dial the number beside it
});
