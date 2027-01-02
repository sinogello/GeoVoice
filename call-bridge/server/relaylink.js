// The one connection to the relay, for all users: the relay gets the list of everything that is shared, and says for which phones a client waits and what has been
// used. See "Main program and relay" in PROTOCOL.md. What it says is checked like what a page says, and goes to the user that the phone belongs to.
import { createConnection } from 'node:net';
import { guard, logError } from './http.js';
import { Share } from './limiter.js';
import { isAddress, isCount, isWord } from './sharing.js';

const MAX_LINE = 64 * 1024;
const FULL = 2 * 1024 * 1024; // so much waits for a relay that takes nothing, then it is cut off
const PAUSES = [1, 2, 4, 10]; // before the next try, in `shareRetry`

const hasPhone = m => typeof m.phone === 'string';

// `accounts`: by user, what runs for them.
export function createRelayLink(config, { access }, accounts) {
  const work = new Share(config.limits.work, 20_000); // like one user
  let relay = null; // the socket, as long as it is connected
  let sent = null; // the last list on it
  let failures = 0;
  let isNew = true;
  let isAway = false; // for longer than a restart takes
  let missing = setTimeout(setAway, config.timers.shareAway, true);

  const sharingOf = id => accounts.get(access.device.get(id)?.user)?.sharing;

  // The pages say so, or everybody would look for the fault at the phone.
  function setAway(value) {
    clearTimeout(missing);
    if (isAway === value) return;
    isAway = value;
    accounts.forEach(({ sharing }) => guard(sharing.relayAway));
  }

  function write(line) {
    if (relay.writableLength > FULL) relay.destroy();
    else relay.write(`${line}\n`);
  }

  // Something in the list may be different. Always all of it.
  function changed() {
    if (!relay) return;
    const all = [...accounts.values()];
    const list = JSON.stringify({ type: 'list', calls: all.some(({ bridge }) => bridge.inCall()), phones: all.flatMap(({ sharing }) => sharing.list()) });
    if (list === sent) return;
    sent = list;
    write(list);
  }

  // Everybody gets their part of it, also those for whom nobody waits any more.
  function wanted(phones) {
    const byUser = Map.groupBy(phones, ({ id }) => access.device.get(id)?.user);
    accounts.forEach(({ sharing }, user) => guard(() => sharing.wanted(new Map(byUser.get(user)?.map(({ id, over }) => [id, over])))));
  }

  const FROM_RELAY = {
    __proto__: null,
    wanted: [m => Array.isArray(m.phones) && m.phones.every(one => typeof one?.id === 'string' && (one.over === null || isCount(one.over))), m => wanted(m.phones)],
    usage: [m => hasPhone(m) && isCount(m.seq) && Array.isArray(m.clients) && m.clients.every(one => one && ['id', 'down', 'up', 'twice'].every(key => isCount(one[key]))), m => {
      sharingOf(m.phone)?.usage(m);
      write(JSON.stringify({ type: 'stored', phone: m.phone, seq: m.seq })); // also for a phone that has been removed, or it would come for ever
      changed();
    }],
    failed: [m => hasPhone(m) && isCount(m.client) && isWord(m.why), m => sharingOf(m.phone)?.failed(m)],
    from: [m => hasPhone(m) && isAddress(m.address) && ['wifi', 'mobile'].includes(m.via), m => sharingOf(m.phone)?.from(m)],
  };

  function hear(line) {
    let usable = false;
    try {
      const m = JSON.parse(line), [check, handle] = FROM_RELAY[m?.type] ?? [];
      usable = check?.(m);
      if (usable) {
        failures = 0;
        handle(m);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) logError(error);
    }
    if (!usable) console.log('忽略了中转程序发来的一条无法识别的消息');
  }

  function connect() {
    const socket = createConnection(config.shareSocket);
    let rest = '', reason;
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      console.log('中转程序已连接');
      relay = socket;
      sent = null;
      setAway(false);
      guard(changed);
    });
    socket.on('data', text => {
      const lines = (rest + text).split('\n');
      const tooMuch = lines.some(line => Buffer.byteLength(line) > MAX_LINE) ? '发来的一行太长' : work.isUsedUp() ? '占用服务器太久' : null;
      if (tooMuch) {
        console.log(`中转程序${tooMuch}，断开连接`);
        return socket.destroy();
      }
      rest = lines.pop();
      work.use(() => lines.forEach(hear));
    });
    socket.on('error', ({ code }) => { reason = code; });
    socket.on('close', () => {
      if (relay === socket) {
        console.log('中转程序断线');
        relay = null;
        missing = setTimeout(setAway, config.timers.shareAway, true);
      } else if (!failures) console.log(`连不上中转程序 ${reason}，会一直再试`);
      setTimeout(connect, PAUSES[Math.min(failures++, PAUSES.length - 1)] * config.timers.shareRetry);
    });
  }

  setTimeout(() => {
    isNew = false;
    guard(changed);
  }, config.timers.shareStart);

  return {
    connect, changed,
    isUp: () => relay !== null,
    isAway: () => isAway,
    // The phones may just not have been here yet.
    isNew: () => isNew,
  };
}
