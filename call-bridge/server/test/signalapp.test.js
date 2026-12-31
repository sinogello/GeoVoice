// The same as in signal.test.js for the page in the Mac app. In a file of its own, because host.js looks only once where the page is.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const sockets = [];
class WebSocket {
  constructor() { sockets.push(this); }
  close() {}
}
const window = { webkit: { messageHandlers: { geovoice: { postMessage() {} } } } }, document = { hidden: true, documentElement: { classList: { toggle() {} } } };
Object.assign(globalThis, { window, location: { origin: 'https://bridge.test' }, document, WebSocket, fetch: async () => ({ status: 204 }) });
const { Signal } = await import('../public/signal.js');

test('the Mac app comes back at once, because calls ring there behind a closed window too', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signal = new Signal({ message() {}, change() {}, urgent: () => false });
  signal.start();
  sockets[0].onmessage({ data: '{"type":"hello"}' });
  sockets[0].onclose({ code: 4000 });
  t.mock.timers.tick(500);
  assert.equal(sockets.length, 2);
  signal.stop();
});
