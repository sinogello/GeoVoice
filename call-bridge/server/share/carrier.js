// How the bytes for a site get to the phone: over a connection of its own, which the phone has opened beforehand. When there is none, this is also where
// it is decided that the phone has to be woken. Nobody outside of this file knows of these connections, so that one for many sites could take their place.
// The rules are in PROTOCOL.md, "The connections of the phone" and "How a client gets a connection".
import { endOf } from './end.js';

const CONFIRMED = 1; // the first byte from the phone: it has read where to go
const REACHED = 0; // the second one, or else one of these
const RESULTS = { 1: 'no_mobile', 2: 'refused', 3: 'no_name', 4: 'no_site', 5: 'slow' };

const now = () => performance.now();

export function createCarrier({ timers, limits }, changed) {
  const lines = new Set(); // the connections of the phone, the oldest first. One without a request is free.
  let opened = -Infinity; // when the last one has come
  const requests = new Set(); // for the sites that have not been reached yet, the oldest first
  let phone = { open: 0, state: 'unknown', online: null }; // what the list says,
  let since = now(); // and for how long it has said so
  let session = { number: 0, count: 0, way: {} }; // the highest that the phone has come with. `way`: another object when it has gone another way.
  let heard = -Infinity; // when something has come from it last
  let isDead = false; // its last way: nothing at all has come over it
  let isUseless = false; // the last number: for somebody who waits the phone needs a new one
  let timer = null;

  const isFree = line => !line.request;
  const isWaiting = request => !request.line;

  function drop(line) {
    lines.delete(line);
    clearTimeout(line.timer);
    line.socket.destroy();
  }

  // Before the phone has confirmed a site nobody has begun with it, so it can go to another connection.
  function giveUp(line) {
    drop(line);
    if (line.request) line.request.line = null;
  }

  function giveUpAll() {
    for (const line of lines) if (!line.request?.isConfirmed) giveUp(line);
  }

  // The free connections lead nowhere, and the phone does not know it.
  function startAnew() {
    if (session.number === phone.open) isUseless = true;
    giveUpAll();
  }

  function lose(request, why) {
    requests.delete(request);
    if (request.line) drop(request.line);
    request.resolve({ why });
  }

  // The connection has closed, or what comes from it is nonsense.
  function over(line) {
    if (!lines.has(line)) return;
    if (!line.request?.isConfirmed) giveUp(line);
    else if (requests.has(line.request)) lose(line.request, 'no_answer');
    else drop(line);
    look();
  }

  function read(line, data) {
    heard = now();
    if (line.session.way === session.way) isDead = false; // it has only stood still
    const { request } = line;
    if (request && !requests.has(request)) return; // the site has been reached: this is for the client, and end.js has it
    let at = 0;
    if (!request?.isConfirmed) {
      if (!request || data[at++] !== CONFIRMED) return over(line);
      request.isConfirmed = true;
      line.timer = setTimeout(() => over(line), timers.result).unref();
      if (at === data.length) return;
    }
    const result = data[at++];
    if (result !== REACHED) return lose(request, RESULTS[result] ?? 'no_answer');
    clearTimeout(line.timer);
    requests.delete(request);
    request.resolve({
      ...endOf(line.socket, line.socket, data.subarray(at), timers.closing),
      isMobile: line.isMobile,
      isLeft: () => line.session.way !== session.way, // the phone has another one by now
    });
  }

  function give(line, request, more) {
    Object.assign(request, { line, given: now() });
    line.request = request;
    const order = Buffer.from(JSON.stringify({ ...request.where, more }));
    const size = Buffer.alloc(2);
    size.writeUInt16BE(order.length);
    line.socket.write(Buffer.concat([size, order]));
  }

  // Who waits, and what for? Asked whenever something has changed, and now and then as long as somebody waits.
  function look() {
    const time = now();
    const isSilent = from => time - Math.max(from, heard) >= timers.dead;

    if ([...requests].some(request => request.line && !request.isConfirmed && isSilent(request.given))) {
      isDead = true;
      startAnew();
    }
    for (const request of requests) {
      if (isWaiting(request) && request.isOver()) lose(request);
      else if (!request.isConfirmed && time - request.since >= timers.wait) {
        // Those in use may well go on: it is the quiet ones that a router forgets. Either this was one, or the phone believes that it still has some.
        if (isWaiting(request) ? phone.state === 'ready' && Math.max(since, opened) <= request.since : time - request.given >= timers.stuck) startAnew();
        lose(request, 'no_answer');
      }
    }

    const free = [...lines].filter(isFree), waiting = [...requests].filter(isWaiting);
    while (free.length && waiting.length) give(free.pop(), waiting.shift(), waiting.length); // the newest: a router may have forgotten the older ones
    if (waiting.length) {
      const { state, online, why } = phone;
      if (online === false) waiting.forEach(request => lose(request, 'offline'));
      else if (state === 'failed' && time - since < timers.failed) waiting.forEach(request => lose(request, why ?? 'no_answer'));
      else if (state === 'ready') {
        if (isSilent(Math.max(since, waiting[0].since))) isUseless = isDead = true;
      } else if (state !== 'starting') isUseless = true;
    }

    changed();
    clearTimeout(timer);
    if ([...requests].some(request => !request.isConfirmed)) timer = setTimeout(look, timers.look).unref();
  }

  return {
    // A client wants to go there. `way` resolves to the end at the phone, see end.js, or to { why }: it cannot be had.
    reach({ host, port, udp }, isOver) {
      const { promise, resolve } = Promise.withResolvers();
      const where = udp ? { udp } : { host, port };
      const request = { where, isOver, resolve, since: now(), line: null, isConfirmed: false };
      requests.add(request);
      look();
      return {
        way: promise,
        cancel() {
          if (requests.has(request)) lose(request);
          else if (request.line) drop(request.line);
        },
      };
    },

    // Whether the phone may come with this session: null, or the HTTP status that refuses it. A higher one is the end of the one before. `from`: where
    // it comes from, as text.
    admit(number, count, from) {
      const isSame = number === session.number;
      if (number !== phone.open || (isSame && count < session.count)) return 409;
      if (!isSame || count > session.count) {
        // A new number alone does not say that the phone has gone another way. And the count begins with 0 for each number, so neither does it say that
        // the phone has not.
        const hasMoved = isSame || count > 0 || from !== session.from || isDead;
        session = { number, count, from, way: hasMoved ? {} : session.way };
        giveUpAll();
      }
      isUseless = isDead = false; // whatever has been, now the phone is here with it
      return [...lines].filter(isFree).length < limits.free ? null : 503;
    },

    add(socket, isMobile) {
      opened = now();
      const line = { socket, session, isMobile, since: opened, request: null, timer: null };
      lines.add(line);
      socket.on('data', data => read(line, data));
      for (const end of ['end', 'close']) socket.on(end, () => over(line));
      look();
    },

    // Something has come from the phone.
    hear() {
      heard = now();
    },

    // The phone puts a new one in the place of each free one that is 2 minutes old. If that is still here its goodbye has got lost.
    sweep() {
      for (const line of lines) if (isFree(line) && now() - line.since >= timers.old) drop(line);
    },

    update(next) {
      const { state, open } = phone;
      phone = { ...next, open: next.open ?? 0 };
      if (phone.open !== open) isUseless = false;
      if (phone.open !== open || phone.state !== state) since = now();
      look();
    },

    // null if nobody waits, else `over`: the phone needs a number that is higher than this one, or null if the last one will do.
    wanted: () => ([...requests].some(isWaiting) ? { over: isUseless ? phone.open : null } : null),

    close(why) {
      for (const request of requests) lose(request, why);
      lines.forEach(drop);
      look();
    },

    counts: () => ({ lines: lines.size, requests: requests.size }),
  };
}
