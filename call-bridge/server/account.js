// One user while the server runs: the open pages, the phones and the call. Nothing in here can reach what belongs to another one.
import { createBark } from './bark.js';
import { createBridge } from './bridge.js';
import { createCalls } from './calls.js';
import { guard, logError } from './http.js';
import { createPages } from './pages.js';
import { createPhones } from './phones.js';
import { createSharing } from './sharing.js';
import { createSms } from './sms.js';

// `store` is that of the user. `counted()` is called when they have one phone more or less. `hello(login)` and `others`: what logins.js and callers.js add to the hello of a page and to what it may send.
// `relay`: null if the server does not offer sharing. It asks each user for what the relay has to know, and nobody hears through it of anybody else.
export function createAccount(config, store, { apple, askCode, build, counted, hello, others, relay }) {
  const room = createPages(config, store.user);
  const bark = apple && createBark(config, store, room, apple);
  const calls = createCalls(config, store, room);
  const sms = createSms(config, store, room, { online: id => phones.online(id), wake: id => phones.wake(id), received: message => bark?.received(message) });
  const sharing = relay && createSharing(config, store, relay, { online: id => phones.online(id), tell: () => phones.tell(), nudge: id => phones.nudge(id) });
  const phones = createPhones(config, store, room, sms, { askCode, counted, drop: id => bridge.drop(id), sharing });
  const sweep = setInterval(() => {
    guard(sms.sweep);
    guard(() => sharing?.sweep());
  }, config.timers.sweep).unref();

  function greeting(login) {
    try {
      return { build, devices: phones.list(), ...store.count(), bark: bark?.show() ?? null, share: sharing?.offer ?? null, ...calls.show(), ...hello(login) };
    } catch (error) {
      logError(error);
      return { build, devices: [], unread: 0, seen: 0, bark: null, share: null, calls: [], missed: 0, user: null, login, logins: [], older: false, users: null, callers: [] };
    }
  }

  const fromPage = { ...calls.fromPage, ...sms.fromPage, ...phones.fromPage, ...bark?.fromPage, ...sharing?.fromPage, ...others };
  const bridge = createBridge(config, room, greeting, fromPage, {
    rings: call => guard(() => bark?.rings(call)),
    missed(call) {
      let stored = false;
      guard(() => bark?.missed(call));
      guard(() => {
        calls.over({ ...call, dir: 'in', reason: 'missed' });
        stored = true;
      });
      return stored;
    },
    quiet: callId => guard(() => bark?.quiet(callId)),
    over: call => guard(() => calls.over(call)),
    talks: () => guard(() => relay?.changed()),
  });

  return {
    bridge, phones, sharing, bark, tellPages: room.tellPages,
    async stop() {
      clearInterval(sweep);
      await bridge.stop();
      phones.stop();
      sharing?.stop();
    },
  };
}
