// When a page connects again. What a browser has to offer for that is made up here.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const sockets = [];
class WebSocket {
  constructor() { sockets.push(this); }
  close() {}
}
const document = { hidden: false, documentElement: { classList: { toggle() {} } } };
Object.assign(globalThis, { window: {}, location: { origin: 'https://bridge.test' }, document, WebSocket, fetch: async () => ({ status: 204 }) });
const { Signal } = await import('../public/signal.js');

test('a page that had to make room for another one waits, unless somebody looks at it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signal = new Signal({ message() {}, change() {}, urgent: () => false });
  const opened = ms => {
    const before = sockets.length;
    t.mock.timers.tick(ms);
    return sockets.length - before;
  };
  const lose = (code, hidden) => {
    sockets.at(-1).onmessage({ data: '{"type":"hello"}' });
    document.hidden = hidden;
    sockets.at(-1).onclose({ code });
  };
  signal.start();
  lose(1006, true);
  assert.equal(opened(500), 1, 'only the connection was lost');
  lose(4000, false);
  assert.equal(opened(500), 1);
  lose(4000, true);
  assert.deepEqual([opened(299_999), opened(1)], [0, 1]);
  lose(4000, true);
  signal.hurry(); // the owner is back
  assert.equal(opened(0), 0);
  assert.equal(sockets.length, 5);
  signal.stop();
});
