// Whoever does not read stops the one who sends to them, and nobody else. The relay runs in a process of its own, so that its memory can be seen.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { runRelay, sleep, startAll, until } from './relaymain.js';
import { give, swallow } from './relayphone.js';

const MB = 1e6;
const start = runRelay;
const memory = ({ child }) => Number(execFileSync('ps', ['-o', 'rss=', '-p', child.pid])) / 1024; // in MiB

// Resolves when nothing has gone through for a while: what this counts stands still.
async function still(count) {
  let before = -1;
  for (let now = count(); now !== before; now = count()) {
    before = now;
    await sleep(150);
  }
  return before;
}

test('a client that does not read stops the site, memory does not grow, and nothing is lost when it goes on', async t => {
  const { relay, phone, go } = await startAll(t, { start, phone: { site: give(50 * MB) } });
  await go({ isKept: false }).closed; // so that all the code has run once before the memory is measured
  const before = memory(relay);

  const client = go({ isKept: false });
  await client.opened;
  client.ws.pause();
  const [line] = await until(() => phone.orders.length === 2 && [...phone.lines].filter(({ order }) => order), 'the site');
  const sent = await still(() => line.socket.bytesWritten - line.socket.writableLength);
  assert.ok(sent < MB, `the site could send ${sent} bytes`);
  assert.ok(memory(relay) - before < 10, `${before} MiB have become ${memory(relay)}`);

  client.ws.resume();
  await client.closed;
  assert.equal(client.received, 50 * MB);
});

test('a site that does not read stops the client in the same way', async t => {
  const { relay, phone, go } = await startAll(t, { start, phone: { site: socket => socket.resume() } });
  const first = go();
  for (let i = 0; i < 49; i++) first.send(Buffer.alloc(MB));
  await first.send(Buffer.alloc(MB));
  const before = memory(relay);

  phone.site = swallow;
  const client = go();
  let sent = 0;
  for (let i = 0; i < 50; i++) client.send(Buffer.alloc(MB)).then(() => { sent += MB; });
  await until(() => phone.orders.length === 2, 'the site');
  await still(() => sent);
  assert.ok(sent <= 5 * MB, `the client could send ${sent} bytes`); // its messages are big, and one is taken as a whole
  assert.ok(memory(relay) - before < 15, `${before} MiB have become ${memory(relay)}`);

  let taken = 0;
  for (const { socket, order } of phone.lines) if (order) socket.on('data', data => { taken += data.length; }).resume();
  await until(() => taken >= 50 * MB && sent === 50 * MB, 'the rest');
});

test('20 clients that stand still do not slow down another one', async t => {
  const site = (socket, { host }) => give(host === 'still.example.com' ? 50 * MB : 20 * MB)(socket);
  const { relay, phone, go } = await startAll(t, { start, phone: { site } });
  // The best of a few, because this computer may have something else to do.
  const best = async () => {
    const times = [];
    for (let i = 0; i < 4; i++) {
      const from = performance.now();
      const client = go({ isKept: false });
      await client.closed;
      assert.equal(client.received, 20 * MB);
      times.push(performance.now() - from);
    }
    return Math.min(...times);
  };
  const alone = await best(), before = memory(relay);
  const stuck = Array.from({ length: 20 }, () => go({ host: 'still.example.com' }));
  for (const client of stuck) client.opened.then(() => client.ws.pause());
  await until(() => phone.orders.length === 24, 'the sites');
  await still(() => [...phone.lines].reduce((all, { socket }) => all + socket.bytesWritten - socket.writableLength, 0));
  const beside = await best();
  assert.ok(beside < 2 * alone + 50, `${alone} ms have become ${beside}`);
  assert.ok(memory(relay) - before < 30, `${before} MiB have become ${memory(relay)}`);
  assert.ok(stuck.every(({ code }) => code === null));
});
