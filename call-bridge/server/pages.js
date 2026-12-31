// The sockets of one user: the open pages, shared by the calls and the SMS, and what comes in from these and from the phones.
import { logError } from './http.js';
import { Limiter, Share } from './limiter.js';

// What a peer has not taken yet waits in memory. One that takes nothing would fill that, so it is cut off. When it comes again it gets everything anew.
const FULL = 2 * 1024 * 1024;
export const isFull = ws => ws.bufferedAmount > FULL;

// Bytes, not a string: of those ws would only count the characters, and all pages can share the same ones.
const pack = message => Buffer.from(JSON.stringify(message));
const pass = (ws, bytes) => (ws && isFull(ws) ? ws.terminate() : ws?.send(bytes, { binary: false }));
export const send = (ws, message) => pass(ws, pack(message));

export function createPages(config, user) {
  const pages = new Set();
  const rate = () => new Limiter({ max: config.limits.messages, ms: 60_000 });
  const rates = { 网页: rate(), 手机: rate() };
  const share = new Share(config.limits.work, 20_000);

  // `who`: which of these two. `known`: what this side may send, each type with the check that makes a message usable.
  function listen(ws, who, known, handle) {
    ws.on('message', (data, isBinary) => {
      const tooMuch = rates[who].wait() ? '发来的消息太多' : share.isUsedUp() ? '占用服务器太久' : null;
      if (tooMuch) {
        if (ws.readyState === ws.OPEN) console.log(`用户 ${user} 的${who}${tooMuch}，断开连接`);
        return ws.terminate();
      }
      rates[who].add();
      let usable = false;
      try {
        const m = isBinary ? null : JSON.parse(data);
        usable = known[m?.type]?.(m);
        if (usable) share.use(() => handle(m));
      } catch (error) {
        if (!(error instanceof SyntaxError)) logError(error); // a SyntaxError only says that it was no JSON
      }
      if (!usable) console.log(`忽略了${who}发来的一条无法识别的消息`);
    });
  }

  function tellPages(message) {
    const bytes = pack(message);
    pages.forEach(page => pass(page, bytes));
  }

  return { pages, share, listen, tellPages };
}
