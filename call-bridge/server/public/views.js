// Which screen is up, the three tabs, the way back, and the room the keyboard leaves. Knows nothing about calls, SMS or settings.
const $ = id => document.getElementById(id), root = document.documentElement, vv = window.visualViewport;
const listeners = [];
/** A window on a computer, with room for a list and beside it what was chosen, see wide.css. */
export const wide = matchMedia('(min-width: 820px) and (min-height: 600px) and (hover: hover)');
/** The owner has this before their eyes. A window beside others can be open all day, so there it counts only while it is in use. */
export const looking = () => !document.hidden && (!wide.matches || document.hasFocus());

let base = 'boot';     // what the call part wants to show: boot, login, dial or call
let up = '';           // the <main> on screen
let tabs = false;      // the SMS part is loaded, and the settings with it
let floor = 0;         // during a call: the history entry below which nobody may go
let closing = null;    // the history is on its way to an entry that has to show the list of this tab (true: of its own), whatever it showed before
let last = null;       // place() as last drawn
let link = null;       // the thread that somebody has come to from outside. Nobody knows whether there is one
/** Whose data this browser keeps, and whose way through the screens. The first user was once the only one, and then it did not say so. */
export const keptFor = () => { try { return localStorage.getItem('user') ?? '1'; } catch { return '1'; } };   // storage can be switched off
export const user = keptFor();

/** n: depth in the history. screen: what the SMS tab shows, '' (the list), 'thread' (then `thread` is its key) or 'new'.
    item: which one of the settings is open, '' if none. */
export const place = () => {
  const { user: whose = '1', n = 0, ...state } = history.state ?? {};   // what somebody else has left in the history says only how deep it is
  const now = { tab: 'phone', screen: '', item: '', ...(whose === user && state), n, user };
  // An older page had the phones beside the SMS, and what it has left in the history outlives it.
  return now.screen !== 'phones' ? now : { ...now, tab: now.tab === 'sms' ? 'settings' : now.tab, screen: '', item: 'phones' };
};
export const shown = () => up;
/** SMS or settings are up, and not what the call part wants to show. */
export const aside = () => up !== base;
export const watch = listener => { listeners.push(listener); };
/** `tab`: also change to that tab. */
export const show = (view, tab) => {
  if (tab) history.replaceState({ ...place(), tab }, '');
  base = view;
  refresh(false);
};
export const withTabs = () => { tabs = true; refresh(true); };

/** An address with a # has led here. If the page was open already, the browser has made an entry for it. That becomes the place `to`, without the #. */
export const land = to => {
  history.replaceState({ user, ...(last && { ...last, n: last.n + 1 }), ...to }, '', location.pathname);
  link = to.thread;
  refresh(true);
};
export const linked = () => link;

// WebKit skips entries that were made without a tap, so all of these run inside one.
const push = to => { link = null; history.pushState({ ...place(), n: place().n + 1, ...to }, ''); refresh(true); };
const replace = to => { link = null; history.replaceState({ ...place(), ...to }, ''); refresh(true); };
// In a wide window one takes the place of the other: the list is still there.
export const open = (screen, thread) => (wide.matches && place().tab === 'sms' && place().screen ? swap(screen, thread) : push({ tab: 'sms', screen, thread }));
export const choose = item => (wide.matches ? replace : push)({ tab: 'settings', item });
export const dialler = () => push({ tab: 'phone' });
export const tab = name => replace({ tab: name });
export const swap = (screen, thread) => replace({ screen, thread });
const LIST = { sms: { tab: 'sms', screen: '', thread: undefined }, settings: { tab: 'settings', item: '' } };   // a tab with nothing open in it
export const close = () => {
  const { n, tab: name } = place();
  if (n <= floor || link) return replace(LIST[name]);   // below a link there can be anything
  closing = name;   // the same thread lies below if the way here led over the dialler, and another tab if it led over that
  history.back();
};

// A swipe from the edge must not end a call.
export function hold(on) {
  if (on && !place().n) history.pushState({ ...place(), n: 1 }, '');
  floor = on ? place().n : 0;
}

history.scrollRestoration = 'manual';
addEventListener('popstate', () => {
  if (location.hash) return;   // not a step back, see land()
  link = null;
  const { n, tab: name } = place();
  if (n < floor) {
    closing = true;   // the swipe still closes the thread
    return history.go(floor - n);
  }
  const list = LIST[closing === true ? name : closing];
  if (list) history.replaceState({ ...place(), ...list }, '');
  closing = null;
  refresh(true);
});

// `own`: the owner has asked for this change.
function refresh(own) {
  const now = place(), inside = base === 'dial' || base === 'call', view = inside && tabs && now.tab !== 'phone' ? now.tab : base;
  // Where an SMS is written, that has the foot of the screen for itself. The way back is at the head.
  $('tabs').hidden = !inside || !tabs || (view === 'sms' && !wide.matches && !!now.screen);
  $('toPhone').ariaCurrent = view === base ? 'page' : null;
  $('toSms').ariaCurrent = view === 'sms' ? 'page' : null;
  $('toSettings').ariaCurrent = view === 'settings' ? 'page' : null;
  if (view !== up) {
    up = view;
    for (const main of document.querySelectorAll('main')) main.hidden = main.id !== view;
    // A tap aimed at the screen that just went away must not press what took its place.
    $(view).inert = !own;
    if (!own) setTimeout(() => { $(view).inert = false; }, 500);
    scrollTo(0, 0);
    fit();
  }
  last = now;
  for (const listener of listeners) listener(last);
}

$('toPhone').addEventListener('click', () => tab('phone'));
$('toSms').addEventListener('click', () => tab('sms'));
$('toSettings').addEventListener('click', () => (up === 'settings' && place().item && !wide.matches ? close() : tab('settings')));
for (const back of document.querySelectorAll('.back')) back.addEventListener('click', close);
wide.addEventListener('change', () => refresh(true));

// iOS lays the keyboard over the page and moves the view. So give the screens that scroll inside the part that is left, but only while the
// keyboard is really there: on some versions the numbers stay wrong after it has gone.
function fit() {
  const typing = aside() && !!document.activeElement?.closest('main') && innerHeight - vv.height > 120 && Math.abs(vv.scale - 1) < .05;
  root.classList.toggle('typing', typing);
  root.style.setProperty('--top', typing ? `${vv.offsetTop}px` : 'auto');
  root.style.setProperty('--high', typing ? `${vv.height}px` : 'auto');
}
for (const type of ['resize', 'scroll']) vv.addEventListener(type, fit);
for (const type of ['focusin', 'focusout']) addEventListener(type, () => setTimeout(fit));
