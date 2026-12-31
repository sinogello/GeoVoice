// The switch for Telegram on the page, which is that of the app on the phone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App, incoming, openApp } from './app.js';
import { openPage, settled, startServer, until } from './helpers.js';

const shown = ({ devices: [{ telegram, telegramWaits }] }) => [telegram, telegramWaits];

async function open(t, telegram, timers) {
  const server = await startServer(t, timers);
  const { page, app } = await openApp(server, { telegram });
  return { server, page, app, set: (on, id = app.device.id) => page.send('device.telegram', { id, on }) };
}

test('switched on the page: the phone hears of it at once, and the page when it is so', async t => {
  const { server, page, app, set } = await open(t, true);
  assert.deepEqual([app.device.telegram, app.device.telegramWaits], [true, false]);
  const second = await openPage(server);
  const held = app.sync({ wait: 5 });
  await settled(page);
  set(false);
  assert.deepEqual(shown(await page.next('devices')), [false, true]);
  assert.deepEqual(shown(await second.next('devices')), [false, true], 'on every page');
  const { send, telegram } = await held;
  assert.deepEqual([send, telegram], [[], false]);

  app.phone.telegram = false;
  assert.ok(!('telegram' in await app.sync()), 'that is settled');
  assert.deepEqual(shown(await page.next('devices')), [false, false]);
});

test('while the phone is away the wish waits for it, and comes with every answer until it is so', async t => {
  const { page, app, set } = await open(t, false, { offline: 50 });
  await until(() => page.got('devices').some(({ devices: [{ online }] }) => !online), 'the phone to be offline');
  page.inbox = [];
  set(true);
  assert.deepEqual(shown(await page.next('devices')), [true, true]);
  assert.equal((await app.sync({ wait: 5 })).telegram, true, 'without waiting');
  assert.equal((await app.sync({ events: [incoming()] })).telegram, true, 'the answer may have got lost');
  app.phone.telegram = true;
  assert.equal((await app.sync()).telegram, undefined);
});

test('switched back before the phone has done it: the last wish counts', async t => {
  const { page, app, set } = await open(t, true);
  const held = app.sync({ wait: 5 });
  await settled(page);
  set(false);
  assert.equal((await held).telegram, false);
  set(true);
  await settled(page);
  assert.deepEqual(shown(page.got('devices').at(-1)), [true, false]);
  app.phone.telegram = false; // that is what it has just been told
  assert.equal((await app.sync({ wait: 5 })).telegram, true);
  app.phone.telegram = true;
  assert.equal((await app.sync()).telegram, undefined);
  await settled(page);
  assert.deepEqual(shown(page.got('devices').at(-1)), [true, false]);
});

test('switched at the phone', async t => {
  const { page, app } = await open(t, true);
  app.phone.telegram = false;
  await app.sync();
  assert.deepEqual(shown(await page.next('devices')), [false, false]);
});

test('an app that cannot be switched', async t => {
  const { page, app, set } = await open(t, undefined);
  assert.equal(app.device.telegram, null);
  const held = app.sync({ wait: 0.3 });
  await settled(page);
  set(false);
  assert.equal((await held).telegram, undefined);
  app.phone.telegram = true;
  await app.sync();
  assert.deepEqual(shown(await page.next('devices')), [true, false]);
  set(false);
  await page.next('devices');
  app.phone.telegram = null; // the bot is gone
  assert.equal((await app.sync()).telegram, undefined);
  assert.deepEqual(shown(await page.next('devices')), [null, false]);
});

test('what is no use as a wish, and a phone that has been removed', async t => {
  const { server, page, app, set } = await open(t, true);
  for (const wrong of ['nobody', 5, null]) set(false, wrong);
  for (const wrong of [0, 'false', null]) set(wrong);
  await settled(page);
  assert.deepEqual(page.got('devices'), []);
  set(false);
  await page.next('devices');
  page.send('device.remove', { id: app.device.id });
  await page.next('devices');
  set(true);
  await settled(page);
  const again = new App(server, { phoneId: app.phoneId, telegram: true });
  await again.pair((await page.ask('device.code')).code);
  assert.equal((await again.sync()).telegram, undefined, 'paired again it begins anew');
});
