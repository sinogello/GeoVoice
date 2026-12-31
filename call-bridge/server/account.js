// One user while the server runs: the open pages, the phones and the call. Nothing in here can reach what belongs to another one.
import { createBark } from './bark.js';
import { createBridge } from './bridge.js';
import { createCalls } from './calls.js';
import { guard, logError } from './http.js';
import { createPages } from './pages.js';
import { createPhones } from './phones.js';
import { createSms } from './sms.js';

// `store` is that of the user. `counted()` is called when they have one phone more or less. `hello(login)` and `others`: what logins.js and callers.js add to the hello of a page and to what it may send.
export function createAccount(config, store, { apple, askCode, build, counted, hello, others }) {
  const room = createPages(config, store.user);
  const bark = apple && createBark(config, store, room, apple);
  const calls = createCalls(config, store, room);
  const sms = createSms(config, store, room, { online: id => phones.online(id), wake: id => phones.wake(id), received: message => bark?.received(message) });
  const phones = createPhones(config, store, room, sms, { askCode, counted, drop: id => bridge.drop(id) });
  const sweep = setInterval(() => guard(sms.sweep), config.timers.sweep).unref();

  function greeting(login) {
    try {
      return { build, devices: phones.list(), ...store.count(), bark: bark?.show() ?? null, ...calls.show(), ...hello(login) };
    } catch (error) {
      logError(error);
      return { build, devices: [], unread: 0, seen: 0, bark: null, calls: [], missed: 0, user: null, login, logins: [], older: false, users: null, callers: [] };
    }
  }

  const bridge = createBridge(config, room, greeting, { ...calls.fromPage, ...sms.fromPage, ...phones.fromPage, ...bark?.fromPage, ...others }, {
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
  });

  return {
    bridge, phones, bark, tellPages: room.tellPages,
    async stop() {
      clearInterval(sweep);
      await bridge.stop();
      phones.stop();
    },
  };
}
