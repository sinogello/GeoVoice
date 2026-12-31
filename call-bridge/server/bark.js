// Tells the iPhone of one user about calls and SMS through the app Bark, see "Bark" in PROTOCOL.md.
import { setTimeout as sleep } from 'node:timers/promises';
import { logError } from './http.js';
import { Limiter } from './limiter.js';
import { lineName, pretty } from './public/number.js';
import { findCode } from './public/smstext.js';

const TRIES = 3;
const MAX_TEXT = 600; // Apple takes 4096 bytes in all
const DAY = 24 * 3600_000;
const DEAD = ['BadDeviceToken', 'DeviceTokenNotForTopic', 'ExpiredToken', 'Unregistered'];

// For what goes on by itself: an error that nobody catches ends the process, and with it a call.
const run = promise => promise.catch(error => { if (error.name !== 'AbortError') logError(error); });

export function createBark(config, { q }, { tellPages }, apple) {
  const { barkAgain, barkRing } = config.timers;
  let saved = JSON.parse(q.setting.get('bark')?.value ?? 'null'); // { token, loud, dead }. `dead`: Apple does not know the token any more
  let state = saved?.dead ? 'token' : '';
  let ringing = null; // { callId, end }
  const texts = new Limiter({ max: config.limits.pushes, ms: 60_000 }); // Apple would not stand many more, and all users share the connection

  const show = () => ({ on: saved !== null, tail: saved?.token.slice(-4) ?? '', loud: saved?.loud ?? false, state });
  const tell = () => tellPages({ type: 'bark', ...show() });

  function save(next) {
    saved = next;
    if (next) q.set.run('bark', JSON.stringify(next));
    else q.unset.run('bark');
  }

  function judge(next) {
    if (next === state) return;
    state = next;
    tell();
  }

  // ---- to Apple

  // `more` is what Bark itself understands, all of it as text. Without a title it is for Bark alone, and nobody sees it. With `signal` it
  // is given up when that says so.
  async function send(what, { id, title, subtitle, body, sound, group, lasts = DAY, ...more }, signal) {
    if (!saved || saved.dead) return;
    const { token } = saved;
    const aps = title ? { alert: { title, subtitle, body }, sound, 'thread-id': group, category: 'myNotificationCategory' } : { 'content-available': 1 };
    const payload = JSON.stringify({ aps: { ...aps, 'mutable-content': 1 }, id, group, isarchive: '0', ...more });
    const headers = {
      'apns-push-type': title ? 'alert' : 'background', 'apns-priority': title ? 10 : 5,
      'apns-expiration': Math.floor((Date.now() + lasts) / 1000), ...(id && { 'apns-collapse-id': id }),
    };
    for (let n = 1; ; n++) {
      const { status, why } = await apple.post(token, headers, payload);
      if (saved?.token !== token) return;
      if (status === 200) {
        console.log(`${what}已送出${n > 1 ? `，第 ${n} 次才成` : ''}`);
        return judge('ok');
      }
      if (status === 410 || DEAD.includes(why)) {
        console.log(`${what}没有送出：iPhone 的 Device Token 已失效`);
        save({ ...saved, dead: true });
        return judge('token');
      }
      const stale = status === 403 && /ProviderToken$/.test(why);
      if (stale) apple.refused();
      const passes = !status || status === 429 || status >= 500;
      if (n === TRIES || !(passes || stale)) {
        console.log(`${what}没有送出：${why}`);
        return judge(passes ? 'unreachable' : 'refused');
      }
      await sleep(n * barkAgain, undefined, { signal });
    }
  }

  // ---- calls

  const asCall = () => ({
    sound: 'multiwayinvitation.caf', call: '1', group: '来电', lasts: barkRing,
    ...(saved?.loud ? { level: 'critical', volume: '7' } : { level: 'timeSensitive' }),
  });
  const about = (word, { callId, number, sim, phone: { model, sims } }) => {
    const { number: own = '', label = '', slot = -1 } = sims.find(({ id }) => id === sim) ?? {};
    return { id: callId, title: `${word} ${number ? pretty(number) : '未知号码'}`, subtitle: `打给 ${lineName(own, label, slot, model)}` };
  };
  const nameOf = (callId, what) => `通话 ${callId.slice(0, 8)} ${what}`;

  async function ring(call, signal) {
    for (;;) {
      await send(nameOf(call.callId, '来电通知'), { ...about('来电', call), body: '点这里打开网页接听', url: `${config.origin}/#call`, ...asCall() }, signal);
      await sleep(state === 'unreachable' ? TRIES * barkAgain : barkRing, undefined, { signal });
    }
  }

  function stop(callId) {
    if (ringing?.callId !== callId) return false;
    ringing.end.abort();
    ringing = null;
    return true;
  }

  // ---- from a page

  // The last one for this iPhone: somebody else could have got hold of a device that is logged in, and want the SMS on their own.
  function farewell() {
    run(send('停用的通知', {
      title: 'Bark 推送已停用', body: '这部 iPhone 不再收到来电和短信的通知。如果不是你停用的，请到网页的“设置”→“登录的设备”里移除不认识的设备，再重新开通。',
      sound: 'default', group: '登录', url: config.origin,
    }));
  }

  function set(page, { token = saved?.token, loud }) {
    if (!token) return tell();
    if (token !== saved?.token) {
      farewell();
      state = '';
    }
    save({ token, loud, dead: token === saved?.token && saved.dead });
    tell();
  }

  function off() {
    save(null);
    state = '';
    tell();
  }

  async function test() {
    if (saved?.dead) save({ ...saved, dead: false }); // perhaps it is good again
    await send('试发的通知', { id: 'test', title: '来电会这样响', body: '短信只响一声。点这里打开网页。', url: config.origin, ...asCall() });
    tell(); // the page waits for an answer, also if nothing has changed
  }

  return {
    show,
    // Again as long as it rings, and at once if there is something new to say.
    rings(call) {
      ringing?.end.abort();
      const end = new AbortController();
      ringing = { callId: call.callId, end };
      run(ring(call, end.signal));
    },
    missed(call) {
      stop(call.callId);
      run(send(nameOf(call.callId, '未接来电的通知'), { ...about('未接来电', call), group: '来电', url: config.origin }));
    },
    // Somebody has taken it or declined it.
    quiet(callId) {
      if (stop(callId)) run(send(nameOf(callId, '撤回来电通知'), { id: callId, delete: '1' }));
    },
    received({ thread, address, text, line }) {
      if (!saved || texts.wait()) return;
      texts.add();
      if (texts.wait()) console.log('短信通知太多，后面的先不送');
      const { number, name, carrier, slot, model } = q.whose.get(line) ?? {};
      const start = text.slice(0, MAX_TEXT).toWellFormed();
      run(send('短信通知', {
        title: pretty(address), subtitle: model && `发给 ${lineName(number, name || carrier, slot, model)}`, body: start === text ? text : `${start}…`,
        sound: 'default', group: thread, url: `${config.origin}/#sms=${encodeURIComponent(thread)}`, copy: findCode(start) ?? undefined,
      }));
    },
    entered(title, body) {
      run(send('登录的通知', { title, body, sound: 'default', group: '登录', url: config.origin }));
    },
    off,
    fromPage: {
      'bark.set': [m => (m.token === undefined || (typeof m.token === 'string' && /^[0-9a-f]{64}$/.test(m.token))) && typeof m.loud === 'boolean', set],
      'bark.off': [() => true, () => {
        farewell();
        off();
      }],
      'bark.test': [() => true, () => { run(test()); }],
    },
  };
}
