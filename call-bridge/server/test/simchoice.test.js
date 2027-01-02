// Choosing on the page which SIM of a phone the mobile data goes through: "Choosing the SIM" in PROTOCOL.md.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CN, HK, pairApp, sendSms, status } from './app.js';
import { addClient, openShared, shown } from './fakerelay.js';
import { addUser, flushed, openPage, restart, sleep, until } from './helpers.js';

const QUIET = 0.15;
const NEVER = { id: 0, state: 'done', why: null }; // what an app says that has not been asked yet
const near = value => assert.ok(Math.abs(value - Date.now()) < 5000, `${value} is not about now`);

// A phone with two SIMs. `choose()`: as if the owner had tapped on the button for the second one. `says()`: what the app says next, and what it gets to hear.
async function openChooser(t, options) {
  const all = await openShared(t, options), { server, page, app, id, share } = all;
  app.phone.lines = [CN, HK];
  Object.assign(share, { sim: 2, chosen: { ...NEVER } });
  await app.sync();
  await shown(page, id, ({ chooses }) => chooses);
  const [first, second] = page.got('devices').at(-1).devices.find(device => device.id === id).lines.map(line => line.id);
  return {
    ...all, first, second,
    choose: (line = second, from = page) => from.send('share.choose', { device: id, line }),
    ask: async (wait = 20) => (await app.sync({ wait })).share.choose,
    says: async (state, why = null, fields) => {
      share.chosen = { ...share.chosen, state, why, ...fields };
      return (await app.sync()).share.choose;
    },
    choice: right => shown(page, id, ({ choice }) => choice && right(choice)).then(({ choice }) => choice),
    sees: async () => (await (await openPage(server)).next('hello')).devices.find(device => device.id === id).share,
  };
}

test('the owner chooses, the phone hears of it at once, and every page how it goes', async t => {
  const { server, page, app, share, second, choose, ask, says, choice, sees } = await openChooser(t), other = await openPage(server);
  assert.deepEqual([(await sees()).chooses, (await sees()).choice], [true, null]);
  const held = ask();
  await flushed(page);
  choose();
  const wanted = await held;
  near(wanted.id);
  assert.deepEqual(wanted, { id: wanted.id, sub: 5 });
  const { at, ...going } = await choice(({ state }) => state === 'going');
  near(at);
  assert.deepEqual(going, { line: second, state: 'going', why: null });
  assert.deepEqual(await ask(), wanted, 'the answer can have got lost');

  assert.equal(await says('going', null, { id: wanted.id }), undefined, 'now it knows');
  assert.equal(await ask(QUIET), undefined);
  assert.equal((await sees()).choice.state, 'going');
  share.sim = 5;
  await says('done');
  assert.deepEqual((({ line, state, why }) => [line, state, why])(await choice(({ state }) => state === 'done')), [second, 'done', null]);
  await flushed(other);
  assert.equal(other.got('devices').at(-1).devices[0].share.choice.state, 'done');
  assert.equal(server.err, '');
});

test('why it has not worked, as the phone says', async t => {
  const { server, choose, ask, says, choice } = await openChooser(t);
  for (const why of ['no_signal', 'calls_off', 'a_later_word']) {
    choose();
    await says('going', null, { id: (await ask()).id });
    await says('failed', why);
    assert.equal((await choice(({ state }) => state === 'failed')).why, why);
  }
  choose();
  const { id } = await ask();
  await says('failed', 'in_call', { id });
  assert.equal((await choice(({ state, why }) => state === 'failed' && why === 'in_call')).why, 'in_call', 'the request in between can have got lost');
  assert.equal(server.err, '');
});

test('without asking the phone: too old, switched off, no such SIM, away', async t => {
  const { server, page, app, id, share, first, second, choose, choice, ask } = await openChooser(t, { timers: { offline: 300 } });
  page.inbox = [];
  const other = await pairApp(server, page, { lines: [CN] });
  const why = async (wanted, line = second) => {
    page.inbox = [];
    choose(line);
    const { at, ...is } = await choice(({ why }) => why === wanted);
    near(at);
    assert.deepEqual(is, { line, state: 'failed', why: wanted });
  };
  for (const line of [other.line, 1e9]) await why('no_sim', line);
  app.phone.lines = [CN];
  await app.sync();
  await why('no_sim');
  app.phone.lines = [CN, HK];
  share.on = false;
  await app.sync();
  await why('off');
  share.on = true;
  delete share.chosen; // 3.4
  await app.sync();
  await why('old');
  assert.equal((await shown(page, id, ({ chooses }) => !chooses)).chooses, false);
  delete app.phone.share; // from before 3.3
  await app.sync();
  await why('old');
  app.phone.share = Object.assign(share, { chosen: { ...NEVER } });
  await app.sync();
  await until(() => page.got('devices').at(-1).devices.find(device => device.id === id).online === false, 'the phone to be away');
  await why('offline');
  assert.equal(await ask(QUIET), undefined, 'it does not hear of it later either');
  choose(first);
  assert.equal((await ask()).sub, 2, 'the one that it has already, and then it says so');
  assert.equal(server.err, '');
});

test('nor after a restart before the phone has been there again', async t => {
  const { server, id, second, choose } = await openChooser(t);
  await restart(server);
  const page = await openPage(server);
  assert.equal((await page.next('hello')).devices[0].share.chooses, false, 'nobody knows yet');
  choose(second, page);
  assert.equal((await shown(page, id, ({ choice }) => choice)).choice.why, 'offline');
});

test('one after another', async t => {
  const { server, page, first, second, choose, ask, says, choice } = await openChooser(t);
  choose();
  choose(first);
  const { id, sub } = await ask();
  assert.equal(sub, 5);
  await says('going', null, { id });
  choose(first);
  await flushed(page);
  assert.equal(await ask(QUIET), undefined);
  await says('done');
  await choice(({ state }) => state === 'done');
  choose(first);
  const next = await ask();
  assert.ok(next.id > id);
  assert.equal(next.sub, 2);
  await says('failed', 'no_signal', { id });
  assert.deepEqual((({ line, state }) => [line, state])(await choice(({ line }) => line === first)), [first, 'going'], 'that is about the one before');
  assert.equal((await ask()).id, next.id);
  assert.notEqual(first, second);
  assert.equal(server.err, '');
});

test('a phone that says nothing, and one that says it late', async t => {
  const { server, page, choose, ask, says, choice, sees } = await openChooser(t, { timers: { simChoice: 400 } });
  const begun = performance.now(), passed = () => performance.now() - begun;
  choose();
  const { id } = await ask();
  await sleep(200);
  await says('going', null, { id });
  assert.equal((await choice(({ state }) => state === 'failed')).why, 'no_answer');
  assert.ok(passed() >= 390 && passed() < 590, `${passed()} ms: what the phone is at does not make it longer`);
  await says('going');
  await flushed(page);
  assert.equal((await sees()).choice.why, 'no_answer', 'that is no news');
  await says('failed', 'blocked');
  const late = await choice(({ why }) => why === 'blocked');
  await sleep(20);
  await says('failed', 'blocked');
  assert.deepEqual((await sees()).choice, late, 'it says the same with every request');

  choose();
  assert.ok((await ask()).id > id);
  await choice(({ state, why }) => state === 'failed' && why === 'no_answer');
  assert.equal(await ask(QUIET), undefined, 'the owner does not expect it any more');
  assert.equal((await sees()).choice, null, 'it is back, and has not taken it: nothing has been changed, so there is nothing to say');
  choose();
  await says('done', null, { id: (await ask()).id });
  const { at } = await choice(({ state }) => state === 'done');
  await sleep(500);
  assert.deepEqual((({ state, at }) => [state, at])((await sees()).choice), ['done', at], 'nothing comes after that');
  assert.equal(server.err, '');
});

test('what breaks off because of it is no news', async t => {
  const { relay, server, page, id, choose, ask, says, choice, sees } = await openChooser(t, { timers: { simQuiet: 300 } });
  const { id: client } = await addClient(page, id);
  let seq = 0;
  const noted = async () => {
    relay.send('failed', { phone: id, client, why: 'no_signal' });
    relay.send('usage', { phone: id, seq: ++seq, clients: [] });
    await relay.next('stored'); // so the server has got to both
    return !!(await sees()).failed;
  };
  choose();
  assert.equal(await noted(), false);
  await says('going', null, { id: (await ask()).id });
  assert.equal(await noted(), false);
  await says('done');
  await choice(({ state }) => state === 'done');
  assert.equal(await noted(), false, 'the client is still at connecting again');
  await sleep(310);
  assert.equal(await noted(), true);
  assert.equal(server.err, '');
});

test('the number is higher than any that the phone has had, also from another server', async t => {
  const { choose, ask, says } = await openChooser(t);
  const far = Date.now() + 1e6;
  await says('done', null, { id: far });
  choose();
  assert.equal((await ask()).id, far + 1);
  await says('done', null, { id: far + 1 });
  await says('done', null, { id: Number.MAX_SAFE_INTEGER }); // nonsense: nothing would ever be high enough
  choose();
  assert.ok((await ask()).id <= 1e14 + 1);
});

test('what is no use in what an app says of it', async t => {
  const { server, app, share, sees, choose, ask } = await openChooser(t);
  for (const wrong of [null, 5, 'done', true, undefined]) {
    share.chosen = wrong;
    assert.equal((await app.sync()).status, 200);
    assert.equal((await sees()).chooses, false);
  }
  choose();
  const odd = { toString: 5 };
  for (const wrong of [[], {}, { id: '5' }, { id: -1.5, state: 7 }, { id: odd, state: odd, why: odd }]) {
    share.chosen = wrong;
    assert.equal((await app.sync()).status, 200);
    assert.equal((await sees()).chooses, true);
  }
  share.chosen = { ...NEVER };
  await app.sync();
  choose();
  const { id } = await ask();
  share.chosen = { id, state: 'later', why: null }; // from an app that is newer than this server
  await app.sync();
  assert.equal((await sees()).choice.state, 'going', 'in any case it does not say that it is done');
  share.chosen = { id, state: 'failed', why: 'x y' };
  await app.sync();
  assert.deepEqual((({ state, why }) => [state, why])((await sees()).choice), ['failed', null]);
  assert.equal(server.err, '');
});

test('what is no use in what a page says, and the phones of somebody else', async t => {
  const { server, page, id, second, choice, choose, ask } = await openChooser(t);
  for (const wrong of [{}, { device: 5, line: second }, { device: id }, { device: id, line: '1' }, { device: id, line: 1.5 }, { device: 'x', line: second }]) page.send('share.choose', wrong);
  const guest = await openPage(await addUser(server, page));
  await guest.next('hello');
  choose(second, guest);
  await flushed(guest);
  await flushed(page);
  assert.equal(await ask(QUIET), undefined);
  choose();
  await choice(({ state }) => state === 'going');
  assert.equal(server.err, '');
});

test('with the phone removed nobody waits for it', async t => {
  const { server, page, id, choose, ask } = await openChooser(t, { timers: { simChoice: 200 } });
  choose();
  await ask();
  page.send('device.remove', { id });
  await flushed(page);
  await sleep(300);
  assert.equal(server.err, '');
});

test('an app that does not do what it is told still gets its SMS', async t => {
  const { page, app, choose, ask } = await openChooser(t);
  choose();
  let answers = 0;
  for (const end = performance.now() + 400; performance.now() < end; answers++) await ask(0.4); // it never says that it has heard of it
  assert.ok(answers <= 7, `${answers} answers`);
  const held = app.sync({ wait: 20 });
  const sms = await sendSms(page, app);
  const { send } = await held;
  assert.equal(send[0].id, sms);
  await app.sync({ events: [status(sms, 'sent')] });
});

