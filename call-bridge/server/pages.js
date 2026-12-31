// The sockets of the open pages of one user, shared by the calls and the SMS.
import { logError } from './http.js';

export const send = (ws, message) => ws?.send(JSON.stringify(message));

export function createPages() {
  const pages = new Set();
  return { pages, tellPages: message => pages.forEach(page => send(page, message)) };
}

// `known`: what this side may send, each type with the check that makes a message usable.
export function listen(ws, who, known, handle) {
  ws.on('message', (data, isBinary) => {
    let usable = false;
    try {
      const m = isBinary ? null : JSON.parse(data);
      usable = known[m?.type]?.(m);
      if (usable) handle(m);
    } catch (error) {
      if (!(error instanceof SyntaxError)) logError(error); // a SyntaxError only says that it was no JSON
    }
    if (!usable) console.log(`忽略了${who}发来的一条无法识别的消息`);
  });
}
