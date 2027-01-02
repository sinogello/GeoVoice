// Waking the phone that shares its mobile data: the numbers, what comes of a test, and how many answers all of that takes. The rest of sharing is in sharing.test.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256 } from '../auth.js';
import { loadConfig } from '../config.js';
import { createSharing } from '../sharing.js';
import { openStore } from '../store.js';
import { openApp, pairApp, sendSms, status } from './app.js';
import { addClient, openShared, Relay, SHARE, shown } from './fakerelay.js';
import { fakeEnv, flushed, openPage, restart, sleep, startServer, until } from './helpers.js';

const hashOf = key => sha256(key).toString('hex');

// What the phone gets to hear: at once if there is something, and nothing after a moment if there is not.
const ask = async (app, wait = 20) => (await app.sync({ wait })).share;
const QUIET = 0.15;

async function tested(page, device) {
  page.send('share.test', { device });
  return page.next('share.tested');
}

test('a client waits, and the phone gets a number', async t => {
  const { relay, page, app, id, share } = await openShared(t);
  relay.wanted([id, null]);
  await relay.settled();
  assert.deepEqual(await ask(app, QUIET), {}, 'there is none yet that it could hear of');
  const held = ask(app);
  await flushed(page);
  relay.wanted([id, 0]);
  const { open, key, ...rest } = await held;
  assert.ok(Math.abs(open - Date.now()) < 5000);
  assert.match(key, /^[\w-]{43}$/);
  assert.deepEqual(rest, {});
  const listed = { id, key: hashOf(key), open, state: 'starting', why: null, online: true, udp: true, left: 2e9, seq: 0, clients: [] };
  assert.deepEqual(await relay.phone(id, ({ open }) => open), listed);

  assert.deepEqual(await ask(app), { open, key }, 'the answer can have got lost');
  assert.deepEqual(await ask(app, 0), { open, key });
  relay.wanted();
  await relay.settled();
  assert.deepEqual(await ask(app, QUIET), {}, 'nobody waits any more');
  relay.wanted([id, null]);
  assert.deepEqual(await ask(app), { open, key }, 'this one will do');
  share.opened = open;
  assert.deepEqual(await ask(app, QUIET), {});
  for (const over of [null, 0, open - 1]) relay.wanted([id, over]);
  await relay.settled();
  assert.deepEqual(await ask(app, QUIET), {}, 'it has that one already');
  assert.equal(relay.lists.at(-1).phones[0].open, open);
});

test('the relay has a number before the phone hears of it', () => {
  const store = openStore(':memory:').of(1), told = [];
  store.q.pair.run('a', 'p', new Uint8Array(32), 1);
  const relay = { isUp: () => true, isAway: () => false, isNew: () => false, changed: () => told.push(['relay', sharing.list()[0].open, sharing.list()[0].key]) };
  const sharing = createSharing(loadConfig(fakeEnv().env), store, relay, {
    online: () => true, tell() {},
    nudge(id) {
      const { open, key } = sharing.wish(id).share;
      told.push(['phone', open, hashOf(key)]);
    },
  });
  sharing.heard('a', SHARE);
  sharing.wanted(new Map([['a', 0]]));
  const [[, open, key]] = told;
  assert.ok(open > 0);
  assert.deepEqual(told, [['relay', open, key], ['phone', open, key]]);
});

test('until the phone has said the number, its state is about an earlier one', async t => {
  const { relay, page, app, id, share } = await openShared(t), state = async right => (await relay.phone(id, right)).state;
  Object.assign(share, { state: 'ready', address: '198.51.100.7' });
  await app.sync();
  assert.equal(await state(({ state }) => state !== 'idle'), 'ready');
  relay.wanted([id, 0]);
  const { open } = await ask(app);
  assert.equal(await state(({ open }) => open), 'starting');
  Object.assign(share, { state: 'failed', why: 'no_signal', address: '' });
  await app.sync();
  await shown(page, id, ({ state }) => state === 'failed'); // the page gets to see what the phone says
  assert.equal(await state(), 'starting');
  share.opened = open;
  await app.sync();
  assert.equal(await state(({ state }) => state !== 'starting'), 'failed');
});

test('two numbers are 10 s apart, and the second one is only made if it is still wanted then', async t => {
  const gap = 300, { relay, page, app, id, share } = await openShared(t, { timers: { shareGap: gap } });
  const next = async () => {
    const { open } = await ask(app);
    share.opened = open;
    return open;
  };
  const apart = (one, other) => assert.ok(other - one >= gap - 2 && other - one < gap + 1000, `${other - one} ms`);
  relay.wanted([id, 0]);
  const first = await next();
  relay.wanted([id, first]);
  const second = await next();
  apart(first, second);
  page.send('share.test', { device: id }); // these count as well
  const third = await next();
  apart(second, third);
  relay.wanted([id, third]);
  await relay.settled();
  relay.wanted([id, null]);
  assert.deepEqual(await ask(app, 1.5 * gap / 1000), {});
  assert.equal((await relay.phone(id)).open, third);
});

test('a number is always higher than the last one, whatever a clock says', async t => {
  const { relay, server, app, id, share } = await openShared(t, { timers: { shareGap: 50 } });
  share.opened = Date.now() + 1e6; // from another server, whose clock was wrong
  await app.sync();
  relay.wanted([id, 0]);
  const first = await ask(app);
  assert.equal(first.open, share.opened + 1);
  share.opened = 0; // the app has been installed anew
  relay.wanted([id, first.open]);
  await restart(server);
  assert.equal((await ask(app)).open, first.open + 1);
  share.opened = Number.MAX_SAFE_INTEGER; // nonsense: no number would ever be high enough
  relay.wanted([id, first.open + 1]);
  await relay.phone(id, ({ open }) => open === first.open + 2);
  assert.deepEqual(await ask(app, QUIET), {});
});

test('after a restart the last number still counts, and one that the phone does not know yet is replaced', async t => {
  const { relay, server, app, id, share } = await openShared(t, { timers: { shareGap: 200 } });
  relay.wanted([id, 0]);
  const first = await ask(app);
  relay.wanted([id, null]);
  relay.lists = [];
  await restart(server);
  const before = await relay.phone(id);
  assert.deepEqual([before.open, before.key, before.state, before.online, before.udp], [first.open, hashOf(first.key), 'unknown', null, null]);
  const second = await ask(app);
  assert.ok(second.open - first.open >= 198, 'also these two are 10 s apart');
  assert.notEqual(second.key, first.key);
  assert.equal((await relay.phone(id, ({ open }) => open === second.open)).key, hashOf(second.key));

  Object.assign(share, { opened: second.open, state: 'ready' });
  await app.sync();
  relay.lists = [];
  await restart(server);
  assert.deepEqual(await ask(app, 0.3), {}, 'what goes on goes on');
  const { open, key, state } = await relay.phone(id, ({ state }) => state === 'ready');
  assert.deepEqual([open, key, state], [second.open, hashOf(second.key), 'ready']);
});

test('paired anew, a phone is not woken with the number that it had before', async t => {
  const { relay, app, id, share } = await openShared(t, { timers: { shareGap: 50 } });
  relay.wanted([id, 0]);
  const first = await ask(app);
  Object.assign(share, { opened: first.open, state: 'ready' });
  await app.sync();
  Object.assign(share, { opened: 0, state: 'idle' }); // the app has forgotten everything, and the relay knows the sessions of that number
  await app.sync();
  relay.wanted([id, null]);
  const second = await ask(app);
  assert.ok(second.open > first.open);
  assert.notEqual(second.key, first.key);
  assert.equal((await relay.phone(id, ({ open }) => open === second.open)).key, hashOf(second.key));
});

test('as long as the relay is away the phone is not woken', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { shareGap: 50, shareRetry: 20, shareTest: 600 } });
  relay.wanted([id, 0]);
  const { open } = await ask(app);
  relay.stop();
  await until(() => server.out.includes('中转程序断线'), 'the end');
  assert.deepEqual(await ask(app, QUIET), {}, 'nobody can use the number that there is');
  page.send('share.test', { device: id });
  assert.deepEqual(await ask(app, QUIET), {}, 'nor a new one');
  assert.equal((await page.next('share.tested')).why, 'no_answer');

  page.send('share.test', { device: id });
  const held = ask(app);
  await flushed(page);
  relay.waiting = [];
  await relay.listen();
  const next = await held;
  assert.ok(next.open > open, 'it is back in time');
  assert.equal((await relay.phone(id, ({ open }) => open === next.open)).key, hashOf(next.key));
  Object.assign(share, { opened: next.open, state: 'ready' });
  await app.sync();
  assert.equal((await page.next('share.tested')).why, null);
});

test('a relay that stays away: the page says so, and it is not the phone', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { shareGap: 50, shareRetry: 20, shareAway: 300 } });
  const says = wanted => shown(page, id, ({ state, why }) => (state === 'failed' ? why : null) === wanted);
  page.send('share.test', { device: id });
  relay.stop();
  await until(() => server.out.includes('中转程序断线'), 'the end');
  const at = performance.now();
  assert.equal((await page.next('share.tested')).why, 'no_relay', 'a test that goes on has its answer as soon as it is sure');
  assert.ok(performance.now() - at > 200, 'a restart is not worth a word');
  await says('no_relay');
  page.send('share.test', { device: id });
  assert.equal((await page.next('share.tested')).why, 'no_relay');
  assert.deepEqual(await ask(app, QUIET), {}, 'the phone hears nothing of it');

  await relay.listen();
  await says(null);
  page.send('share.test', { device: id });
  const { open } = await ask(app);
  Object.assign(share, { opened: open, state: 'ready' });
  await app.sync();
  assert.equal((await page.next('share.tested')).why, null);
});

test('a relay that has never been there', async t => {
  const relay = new Relay(t), server = await startServer(t, { shareRetry: 20, shareAway: 100 }, relay.env), { page, app } = await openApp(server, { share: { ...SHARE } });
  await shown(page, app.device.id, ({ state, why }) => state === 'failed' && why === 'no_relay');
});

// ---- the test of the page

test('what comes of a test', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { shareGap: 50, shareTest: 400 } }), second = await openPage(server);
  const run = async (...states) => {
    page.send('share.test', { device: id });
    share.opened = (await ask(app)).open;
    for (const state of states) {
      Object.assign(share, { why: null, address: '', ...state });
      await app.sync();
    }
    const { type, device, ...rest } = await page.next('share.tested');
    assert.deepEqual([type, device], ['share.tested', id]);
    return rest;
  };
  relay.send('from', { phone: id, address: '203.0.113.7', via: 'wifi' });
  const wifi = '203.0.113.7', via = 'wifi';
  assert.deepEqual(await run({ state: 'starting' }, { state: 'ready', address: '198.51.100.7' }), { why: null, address: '198.51.100.7', wifi, via });
  assert.deepEqual(await run({ state: 'ready', address: '198.51.100.8' }), { why: null, address: '198.51.100.8', wifi, via }, 'also if it is ready already');
  assert.deepEqual(await run({ state: 'starting' }, { state: 'failed', why: 'no_mobile' }), { why: 'no_mobile', address: '', wifi, via });
  assert.equal((await run({ state: 'failed', why: '没有' })).why, 'no_answer', 'it has to be a word');
  const began = performance.now();
  assert.equal((await run({ state: 'starting' }, { state: 'idle' })).why, 'no_answer');
  assert.ok(performance.now() - began >= 400, 'until the time is over it can still become ready');
  assert.equal((await run()).why, 'no_answer');
  await flushed(second);
  assert.deepEqual([page.got('share.tested'), second.got('share.tested')], [[], []], 'one answer each, and only for the page that has asked');
});

test('each page gets what comes of its own test', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { shareGap: 200 } }), [later, gone] = [await openPage(server), await openPage(server)];
  page.send('share.test', { device: id });
  const first = (await ask(app)).open;
  for (const other of [later, gone]) other.send('share.test', { device: id });
  const second = (await relay.phone(id, ({ open }) => open > first)).open;
  gone.ws.terminate();
  Object.assign(share, { opened: first, state: 'failed', why: 'no_signal' });
  const held = ask(app);
  assert.equal((await page.next('share.tested')).why, 'no_signal', 'this was about the first number, and it does not wait for the second');
  await flushed(later);
  assert.deepEqual(later.got('share.tested'), [], 'who has asked later wants to know how it is from then on');
  assert.equal((await held).open, second);
  Object.assign(share, { opened: second, state: 'ready', why: null });
  await app.sync();
  assert.equal((await later.next('share.tested')).why, null);
  assert.equal(server.err, '');
});

test('a phone that may not share is not woken, and a test says why', async t => {
  const { relay, server, page, app, id, share } = await openShared(t, { timers: { offline: 100, shareStart: 1, shareGap: 50 } }), { id: client } = await addClient(page, id);
  share.told = client;
  await app.sync();
  const why = async wanted => {
    relay.wanted([id, 0]); // as if it had not heard of it yet
    await relay.settled();
    assert.equal((await tested(page, id)).why, wanted);
    assert.equal((await app.sync()).share?.open, undefined, wanted);
    relay.wanted(); // on the way to the next one it may share for a moment
    await relay.settled();
  };
  const set =fields => page.send('share.set', { device: id, ...fields });
  share.on = false;
  await app.sync();
  await why('off');
  delete app.phone.share;
  await app.sync();
  await why('old');
  app.phone.share = share;
  share.on = true;
  set({ paused: true });
  await app.sync();
  await why('paused');
  set({ paused: false, day: 10e6 });
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 10e6, up: 0, twice: 0 }] });
  await why('used_up');
  set({ day: 2e9 });
  await until(() => page.got('devices').at(-1).devices[0].online === false, 'the phone to be away');
  relay.wanted([id, 0]);
  await relay.settled();
  assert.equal((await tested(page, id)).why, 'offline');
  assert.equal((await relay.phone(id, ({ online }) => !online)).open, 0, 'for none of these a number has been made');
  assert.ok((await ask(app)).open, 'and now it may');
  set({ paused: true });
  await flushed(page);
  assert.deepEqual(await ask(app, 0), {}, 'but it does not get this number any more');
  assert.equal(server.err, '');
});

test('a test ends as soon as something comes in between', async t => {
  const { relay, page, app, id, share } = await openShared(t, { timers: { shareGap: 50 } }), { id: client } = await addClient(page, id);
  const begin = async () => {
    page.send('share.test', { device: id });
    share.opened = (await ask(app)).open;
    share.state = 'starting';
    await app.sync();
  };
  share.told = client;
  await begin();
  page.send('share.set', { device: id, paused: true });
  assert.equal((await page.next('share.tested')).why, 'paused');
  page.send('share.set', { device: id, paused: false, day: 10e6 });
  await begin();
  relay.send('usage', { phone: id, seq: 1, clients: [{ id: client, down: 10e6, up: 0, twice: 0 }] });
  assert.equal((await page.next('share.tested')).why, 'used_up');
  page.send('share.set', { device: id, day: 2e9 });
  await begin();
  page.send('device.remove', { id });
  assert.equal((await page.next('share.tested')).why, 'offline');
});

test('for a minute after the start nobody knows whether a phone is away', async t => {
  const { relay, server, app, id, share } = await openShared(t, { timers: { shareStart: 1000, shareGap: 50 } });
  relay.lists = [];
  await restart(server);
  assert.equal((await relay.phone(id)).online, null);
  const page = await openPage(server);
  page.send('share.test', { device: id });
  await flushed(page);
  Object.assign(share, { opened: (await ask(app)).open, state: 'ready' });
  await app.sync();
  assert.equal((await page.next('share.tested')).why, null, 'so a test waits for it');

  const began = performance.now();
  await restart(server);
  assert.equal((await relay.phone(id, ({ online }) => online === false)).state, 'unknown');
  assert.ok(performance.now() - began >= 1000, 'and after that minute it is away');
  assert.equal((await tested(await openPage(server), id)).why, 'offline');
});

// ---- the worst that can happen: the app keeps quiet for a minute, with the SMS as well, once it has got more than 20 answers in one

const GAP = 150; // in place of 10 s, so that a minute has 900 ms

// The app as it goes on by itself: one request after the other, and when its state changes it cuts the one that is held, and the next goes out at once.
// `states`: what comes of a number. Without them it takes no notice of numbers.
function play(app, states) {
  const { share } = app.phone, answers = [];
  let request, isOver = false;
  function become(open, [state, ...rest]) {
    if (!state || share.opened !== open) return;
    Object.assign(share, { state, why: state === 'failed' ? 'no_mobile' : null });
    request.gone();
    setTimeout(become, 10, open, rest);
  }
  (async () => {
    while (!isOver) {
      request = app.sync({ wait: 20 });
      const answer = await request.catch(() => null);
      if (answer?.status === 200) {
        answers.push({ at: performance.now(), ...answer.share });
        const { open } = answer.share ?? {};
        if (states && open > share.opened) become(share.opened = open, states);
      } else await sleep(answer ? 20 : 2); // cut by itself, or the server is being restarted
    }
  })();
  return { answers, stop: () => { isOver = true; request.gone(); } };
}

// So many of them have come in what is a minute here, at the worst moment. A little less than a minute, because nothing comes to the millisecond.
const most = answers => Math.max(...answers.map(({ at }) => answers.filter(other => other.at >= at && other.at < at + 5.5 * GAP).length));

// A relay for which no number is ever good enough, whatever the phone says.
const greedy = ({ relay, id }) => {
  relay.heard = ({ phones: [phone] }) => phone && relay.wanted([id, phone.open]);
  relay.heard(relay.lists.at(-1));
};
const press = ({ page, id }) => page.send('share.test', { device: id });
const swap = async ({ page, id, clients }) => {
  page.send('share.add', { device: id, name: 'Mac' });
  clients.push((await page.next('share.added')).id);
  if (clients.length > 1) page.send('share.remove', { id: clients.shift() });
};

// The main program is restarted in the middle. What is being held then gets an answer, so that is one more. And an app that does not do what it is told gets its six
// once again after that: the new one knows the last number, but not how often the old one has answered.
const GOOD = 6 + 1, BAD = 6 + 1 + 6;

// [what happens, how many answers that may be in a minute, what comes of a number, what is done once, what is done over and over]
const WORST = [
  ['a client waits, and the phone fails each time', GOOD, ['starting', 'failed'], greedy],
  ['a client waits, and the phone never gets any further', GOOD, ['starting'], greedy],
  ['a client waits, and the phone gives up each time', GOOD, ['starting', 'ready', 'idle'], greedy],
  ['a client waits, and the phone never takes over the number', BAD, null, greedy],
  ['somebody presses the button for the test', GOOD, ['starting', 'ready'], () => {}, press],
  ['somebody presses it, and the phone never takes over the number', BAD, null, () => {}, press],
  ['a client waits, and somebody presses the button', GOOD, ['starting', 'failed'], greedy, press],
  ['clients come and go, and the phone never says that it has told anybody', BAD, ['starting', 'ready'], () => {}, swap],
  ['all of it together', BAD, null, greedy, press, swap],
];

test('whatever happens, the phone gets few answers', { concurrency: true }, t => Promise.all(WORST.map(([name, allowed, states, once, ...often]) => t.test(name, async t => {
  const all = await openShared(t, { timers: { shareGap: GAP, shareRetry: 20 }, env: { LIMITS: '{"syncs":100000,"allSyncs":100000}' } });
  const { server, app } = all, { answers, stop } = play(app, states), counts = [];
  all.clients = [];
  once(all);
  for (const isLast of [false, true]) {
    const before = answers.length; // then twice as long as what is a minute here
    for (const end = performance.now() + 12 * GAP; performance.now() < end; await sleep(15)) for (const act of often) await act(all);
    counts.push(answers.length - before);
    if (isLast) break;
    await restart(server);
    all.page = await openPage(server);
  }
  stop();
  const worst = most(answers), numbers = [...new Set(answers.map(({ open }) => open).filter(Boolean))];
  t.diagnostic(`${worst} in a minute, ${counts.join(' and ')} in all, ${numbers.length} numbers`);
  assert.ok(worst <= allowed, `${worst}`);
  assert.ok(Math.min(...counts) >= 6, 'else this has not tested anything');
  numbers.slice(1).forEach((open, n) => assert.ok(open - numbers[n] >= GAP - 2, `${open - numbers[n]} ms`));
  assert.equal(server.err, '');
}))));

test('an app that does not do what it is told still gets its SMS, and the number later', async t => {
  const { relay, page, app, id } = await openShared(t, { timers: { shareGap: 300 } });
  relay.wanted([id, 0]);
  const began = performance.now(), { open } = await ask(app);
  for (let n = 0; n < 5; n++) assert.equal((await ask(app)).open, open);
  const held = app.sync({ wait: 20 });
  await flushed(page);
  const sms = await sendSms(page, app), { send, share } = await held;
  assert.deepEqual([send.map(({ id }) => id), share.open], [[sms], open]);
  assert.ok(performance.now() - began < 1700);
  await app.sync({ events: [status(sms, 'accepted')] });
  assert.equal((await ask(app)).open, open);
  assert.ok(performance.now() - began >= 1800, 'it has had its six of this minute');
});

test('an app that says nonsense does not keep the other phones from being woken', async t => {
  const { relay, server, page, app, id, share } = await openShared(t), other = await pairApp(server, page, { share: { ...SHARE } });
  for (const opened of [1e15, Number.MAX_SAFE_INTEGER, -5]) {
    share.opened = opened;
    await app.sync();
    relay.wanted([id, 0]);
    const { open } = await relay.phone(id, ({ open }) => open);
    relay.wanted([id, open], [other.device.id, 0]); // all of them are in one line
    assert.ok((await ask(other)).open);
  }
});

test('the phones of one user do not hold up each other', async t => {
  const { relay, server, page, app, id } = await openShared(t), other = await pairApp(server, page, { share: { ...SHARE } });
  const held = [ask(app), ask(other)];
  await flushed(page);
  relay.wanted([other.device.id, 0]);
  const first = await held[1];
  relay.wanted([other.device.id, 0], [id, 0]);
  const second = await held[0];
  assert.notEqual(first.key, second.key);
  const { phones } = await relay.list(({ phones }) => phones.every(({ open }) => open));
  assert.deepEqual(new Map(phones.map(({ id, key }) => [id, key])), new Map([[id, hashOf(second.key)], [other.device.id, hashOf(first.key)]]));
});
