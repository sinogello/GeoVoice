import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CN, HK, incoming, openApp, pairApp, sendSms, status } from './app.js';
import { openPage, sleep, startServer, until } from './helpers.js';

const TO = { to: '13800138000', text: '你好', age: 0 };

test('the same request twice is one SMS, the same text twice is two', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const id = randomUUID();
  for (let n = 0; n < 3; n++) page.send('sms.send', { id, line: app.line, ...TO });
  for (let n = 0; n < 3; n++) assert.equal((await page.sms(id)).state, 'queued');
  const other = await sendSms(page, app);
  const { send } = await app.sync();
  assert.deepEqual(send.map(sms => [sms.id, sms.to, sms.text]), [[id, '+8613800138000', '你好'], [other, '+8613800138000', '你好']]);
  await app.sync({ events: [status(id, 'accepted'), status(id, 'sent'), status(other, 'accepted')] });

  // A page that did not hear the answer asks again, whatever has changed in the meantime.
  app.phone.lines = [];
  app.phone.canSend = false;
  await app.sync();
  page.inbox.length = 0;
  page.send('sms.send', { id, line: app.line, ...TO, age: 3600_000 });
  assert.equal((await page.sms(id)).state, 'sent');
  for (const other of [{ text: 'something else' }, { line: app.line + 1 }]) {
    page.send('sms.send', { id, line: app.line, ...TO, ...other });
    assert.equal((await page.next('sms.rejected')).reason, 'id_used');
  }
  page.send('sms.delete', { id });
  page.send('sms.send', { id, line: app.line, ...TO });
  for (let n = 0; n < 2; n++) assert.deepEqual((await page.next('sms')).deleted, { id }, 'and also after it was deleted');
  assert.deepEqual((await app.sync()).send, []);
});

test('what can be wrong with an SMS from a page', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server, { lines: [CN, HK] });
  const [cn, hk] = app.device.lines.map(line => line.id);
  const other = await pairApp(server, page, { canSend: false });
  const why = async fields => {
    const id = randomUUID();
    page.send('sms.send', { id, line: cn, ...TO, ...fields });
    const { reason, ...rejected } = await page.next('sms.rejected');
    assert.equal(rejected.id, id);
    return reason;
  };
  assert.equal(await why({ to: '12' }), 'bad_number');
  assert.equal(await why({ to: '#BANK' }), 'bad_number');
  assert.equal(await why({ to: '110' }), 'emergency_number');
  assert.equal(await why({ to: '12110' }), 'emergency_number');
  assert.equal(await why({ text: '' }), 'bad_text');
  assert.equal(await why({ text: ' \n ' }), 'bad_text');
  assert.equal(await why({ text: '长'.repeat(1001) }), 'bad_text');
  assert.equal(await why({ line: 999 }), 'no_line');
  assert.equal(await why({ line: other.line }), 'cannot_send');
  assert.equal(await why({ line: hk }), 'wrong_line', 'a mainland number without +86 on the Hong Kong SIM');
  assert.equal(await why({ to: '6123 4567' }), 'wrong_line');
  assert.equal(await why({ to: '10661234' }), 'short_number');
  assert.equal(await why({ line: hk, to: '10086' }), 'short_number');
  for (const age of [60_001, -1, undefined, 'now']) assert.equal(await why({ age }), 'too_old');
  for (const useless of [{ id: undefined }, { id: 5 }, { id: 'x' }, { line: '1' }, { line: null }, { to: 5 }, { text: null }]) {
    page.send('sms.send', { id: randomUUID(), line: cn, ...TO, ...useless });
  }
  await until(() => server.out.match(/无法识别/g)?.length === 7, 'all of them in the log');
  assert.deepEqual((await app.sync()).send, []);
  const id = await sendSms(page, { line: hk }, { to: '6123 4567' });
  assert.deepEqual((await app.sync()).send, [{ id, sub: 5, to: '+85261234567', text: '你好', expired: false }]);
});

test('an SMS for a phone that is not there', async t => {
  const server = await startServer(t, { offline: 200 });
  const { page, app } = await openApp(server);
  await until(() => page.got('devices').some(m => !m.devices[0].online), 'offline');
  const id = randomUUID();
  page.send('sms.send', { id, line: app.line, ...TO });
  assert.deepEqual(await page.next('sms.rejected'), { type: 'sms.rejected', id, reason: 'phone_offline' });
  assert.deepEqual((await app.sync()).send, [], 'and it does not go out later');
  // Nor when a copy of the request arrives now, over the socket the page had before. The page has said "not sent".
  const older = await openPage(server);
  older.send('sms.send', { id, line: app.line, ...TO });
  assert.equal((await older.next('sms.rejected')).reason, 'phone_offline');
  assert.deepEqual((await app.sync()).send, []);
  await sendSms(page, app);
});

test('a text that the database does not keep as it is', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  for (const [typed, kept] of [['half an emoji \ud83d', 'half an emoji \ufffd'], ['a\0b', 'ab']]) {
    const id = randomUUID();
    for (let n = 0; n < 2; n++) {
      page.send('sms.send', { id, line: app.line, ...TO, text: typed });
      assert.equal((await page.sms(id)).text, kept, 'the repeated one is recognised');
    }
    assert.equal((await app.sync()).send.at(-1).text, kept);
  }
  assert.equal(page.got('sms.rejected').length, 0);
});

test('deleting', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const second = await openPage(server);
  const id = await sendSms(page, app);
  const thread = '+8613800138000';
  const incomingOne = incoming({ from: thread });
  await app.sync({ events: [incomingOne] });
  const { seq } = await page.sms(incomingOne.id);
  second.inbox.length = 0;

  // One that is on its way stays, and every page is told so.
  page.send('sms.delete', { thread, upTo: seq });
  const told = await second.next('sms');
  assert.deepEqual([told.deleted, told.messages.map(sms => sms.id), told.thread.last.id, told.thread.lastIn, told.unread], [{ thread, upTo: seq }, [id], id, 0, 0]);
  page.inbox.length = 0;
  page.send('sms.delete', { id });
  assert.deepEqual([(await page.sms(id)).deleted, second.got('sms').length], [undefined, 0]);
  assert.equal((await app.sync()).send.length, 1);

  await app.sync({ events: [status(id, 'sent')] });
  await second.sms(id, 'sent');
  page.send('sms.delete', { id });
  const { deleted, thread: left } = await until(() => second.got('sms').find(m => m.deleted), 'deleted');
  assert.deepEqual([deleted, left], [{ id }, { key: thread, last: null, lastIn: 0 }]);
  assert.deepEqual((await page.ask('sms.threads')).threads, []);
  page.inbox.length = 0;
  await app.sync({ events: [status(id, 'delivered'), incomingOne] });
  page.send('sms.delete', { id: 'x'.repeat(20) });
  assert.deepEqual((await page.next('sms')).deleted, { id: 'x'.repeat(20) });
  assert.equal(page.got('sms').length, 0, 'neither a report nor a repeated upload brings anything back');
});

test('unread, on two pages', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const second = await openPage(server);
  const [a, b, c] = [incoming(), incoming(), incoming({ from: '10086' })];
  await app.sync({ events: [a, b, c] });
  const first = await page.sms(a.id);
  assert.deepEqual([(await second.sms(c.id)).unread, (await second.sms(b.id)).thread.lastIn], [3, first.seq + 1]);
  await sendSms(page, app);
  second.inbox.length = 0;
  page.send('sms.seen', { seq: first.seq }); // the page had not shown the others yet
  assert.deepEqual(await second.next('sms'), { type: 'sms', unread: 2, seen: first.seq });
  page.send('sms.seen', { seq: first.seq });
  page.send('sms.seen', { seq: 0 });
  page.send('sms.seen', { seq: 1e9 });
  assert.deepEqual(await second.next('sms'), { type: 'sms', unread: 0, seen: first.seq + 3 }, 'only forwards, and not beyond what there is');
  await app.sync({ events: [a, b, c] });
  const { unread, seen } = await (await openPage(server)).next('hello');
  assert.deepEqual([unread, seen], [0, first.seq + 3], 'a repeated upload does not make them unread again');
  const next = incoming();
  await app.sync({ events: [next] });
  assert.equal((await second.sms(next.id)).unread, 1);
});

test('read in its thread', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const [here, other, late] = [incoming(), incoming({ from: '10086' }), incoming()];
  await app.sync({ events: [other, here, late] });
  const { seq, thread } = await page.sms(here.id);
  await page.sms(late.id);
  page.inbox.length = 0;
  const told = async more => {
    page.send('sms.seen', more);
    const { unread, seen } = await page.next('sms');
    return [unread, seen];
  };
  assert.deepEqual(await told({ thread: thread.key, seq }), [2, 0], 'the other thread is still new, and so is what came after it');
  page.send('sms.seen', { thread: thread.key, seq }); // no news, so nobody is told
  page.send('sms.seen', { thread: '', seq: 1e9 });
  assert.deepEqual(await told({ thread: thread.key, seq: 1e9 }), [1, 0]);
  page.send('sms.threads');
  assert.deepEqual((await page.next('sms.threads')).threads.map(({ key, last }) => [key, last.read]), [[thread.key, 1], ['10086', 0]], 'one seen by itself says so');
  assert.deepEqual(await told({ thread: '10086', seq: 1e9 }), [0, seq + 1], 'nothing is new any more: the list has been seen as well');
  await app.sync({ events: [here, incoming()] });
  assert.equal((await page.next('sms')).unread, 1);
});

test('threads and messages by the page', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server, { lines: [CN, HK] });
  for (const _ of [1, 2]) await app.sync({ events: Array.from({ length: 60 }, (_, n) => incoming({ from: `106${1000 + n}`, text: `${n}` })) });
  await app.sync({ events: Array.from({ length: 70 }, (_, n) => incoming({ from: '95588', text: `${n}` })) });
  const first = await page.ask('sms.threads');
  assert.deepEqual([first.threads.length, first.more, first.before, first.threads[0].key, first.threads[0].last.text], [50, true, undefined, '95588', '69']);
  const before = first.threads.at(-1).last.seq;
  const rest = await page.ask('sms.threads', { before });
  assert.deepEqual([rest.threads.length, rest.more, rest.before], [11, false, before]);
  assert.equal(new Set([...first.threads, ...rest.threads].map(thread => thread.key)).size, 61);
  const newest = await page.ask('sms.messages', { thread: '95588' });
  assert.deepEqual([newest.messages.length, newest.more, newest.thread, newest.messages[0].text], [50, true, '95588', '69']);
  const older = await page.ask('sms.messages', { thread: '95588', before: newest.messages.at(-1).seq });
  assert.deepEqual([older.messages.length, older.more, older.messages.at(-1).text], [20, false, '0']);
  assert.deepEqual((await page.ask('sms.messages', { thread: 'nobody' })).messages, []);
});

test('one thread for a number, over both SIMs and both directions', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server, { lines: [CN, HK] });
  await app.sync({ events: [incoming({ from: '+8613800138000' }), incoming({ from: '13800138000' }), incoming({ from: '+86 138 0013 8000', sub: 5, slot: 1 })] });
  await sendSms(page, app, { to: '138-0013-8000' });
  await app.sync({ events: [incoming({ from: '91234567', sub: 5, slot: 1 }), incoming({ from: '+85291234567', sub: 5, slot: 1 }), incoming({ from: '#BANK' }), incoming({ from: 'BANK' })] });
  const { threads } = await page.ask('sms.threads');
  assert.deepEqual(threads.map(thread => thread.key), ['BANK', '#BANK', '+85291234567', '+8613800138000']);
  assert.equal((await page.ask('sms.messages', { thread: '+8613800138000' })).messages.length, 4);
});

test('an SMS on a SIM the phone had not told about', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server, { lines: null });
  const event = incoming({ sub: 9, slot: 1 });
  await app.sync({ events: [event] });
  await until(() => page.got('sms').length, 'the SMS');
  const inbox = page.inbox.filter(m => m.type !== 'users');
  assert.deepEqual(inbox.map(m => m.type), ['devices', 'sms'], 'the line comes before the SMS that points to it');
  const { line } = await page.sms(event.id);
  assert.equal(inbox[0].devices[0].lines[0].id, line);
  app.phone.lines = [{ ...HK, sub: 9 }];
  page.inbox.length = 0;
  await app.sync();
  const { devices: [device] } = await page.next('devices');
  assert.deepEqual(device.lines.map(({ id, carrier, active }) => [id, carrier, active]), [[line, 'HK Mobile', true]]);
});

test('the limits count parts, and not what no phone has fetched', async t => {
  const server = await startServer(t, { unfetched: 300, sweep: 50 }, { LIMITS: '{"smsHour":20}' });
  const { page, app } = await openApp(server);
  const refused = async text => {
    page.send('sms.send', { id: randomUUID(), line: app.line, ...TO, text });
    return (await page.next('sms.rejected')).reason;
  };
  const long = await sendSms(page, app, { text: '长'.repeat(1000) }); // 15 parts
  assert.equal(await refused('长'.repeat(400)), 'rate_limited'); // 6 parts
  await page.sms(long, 'failed');
  await sendSms(page, app, { text: '长'.repeat(1000) });
  await sendSms(page, app, { text: '长'.repeat(300) }); // 5
  assert.equal((await app.sync()).send.length, 2);
  assert.equal(await refused('短'), 'rate_limited');
  page.send('sms.delete', { thread: '+8613800138000', upTo: 1000 });
  assert.equal(await refused('短'), 'rate_limited', 'deleting does not make room');
});

test('an error in the SMS part does not hurt the page', async t => {
  const server = await startServer(t);
  const { page, app } = await openApp(server);
  const { DatabaseSync } = await import('node:sqlite');
  const other = new DatabaseSync(`${server.env.STATE_DIRECTORY}/sms.db`);
  other.exec('BEGIN IMMEDIATE'); // as good as a disk that is full
  const id = randomUUID();
  page.send('sms.send', { id, line: app.line, ...TO });
  page.send('call.start', { number: '5', mode: 'sim' });
  assert.equal((await page.next('call.rejected')).reason, 'bad_number', 'the socket goes on');
  assert.deepEqual([page.got('sms').length, page.got('sms.rejected').length], [0, 0], 'nothing was stored, and nothing is claimed');
  assert.match(server.err, /^出错 database is locked .*store\.js/);
  other.exec('ROLLBACK');
  other.close();
  page.send('sms.send', { id, line: app.line, ...TO });
  assert.equal((await page.sms(id)).state, 'queued');
  await sleep(20);
});
