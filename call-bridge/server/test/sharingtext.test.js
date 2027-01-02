// What the page says about the mobile data that a phone shares.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { choiceText, limitOf, noChoiceText, noShareText, notOpened, shareState, shareWord, sizeText, testedText } from '../public/smstext.js';

const GB = 1e9;
const phone = (share = {}, online = true, seenAt = null) => ({
  online, seenAt,
  share: { on: true, paused: false, state: 'idle', why: null, day: 2 * GB, month: 20 * GB, usedDay: 0, usedMonth: 0, ...share },
});
const UNKNOWN = '手机没有说明原因。请在这台手机上打开“通信中转”看一下。';

test('every reason of the contract has words of its own, and one of a later version has some too', () => {
  const words = ['no_mobile', 'no_signal', 'roaming', 'vpn', 'blocked', 'no_server', 'crashed',   // of the phone
    'offline', 'used_up', 'no_answer', 'refused', 'no_name', 'no_site', 'slow',   // why one site could not be had
    'old', 'off', 'paused', 'no_relay', 'full', 'gone'];   // only of the server
  const texts = words.map(noShareText);
  assert.equal(new Set(texts).size, words.length);
  for (const [i, text] of texts.entries()) assert.match(text, /^[^a-z_]+。$/, words[i]);
  for (const word of ['later', 'toString', '__proto__', '', null, undefined]) assert.equal(noShareText(word), UNKNOWN);
});

test('the state of a phone: what is in the way first', () => {
  const failed = { state: 'failed', why: 'vpn' }, much = { usedDay: 2 * GB, usedMonth: 20 * GB };
  for (const [word, look, text, ...device] of [
    ['old', 'idle', '手机上的“通信中转”版本太低', { on: null, state: 'unknown', paused: true, ...much }, false],
    ['off', 'idle', '手机上没有打开', { on: false, paused: true, ...much }, false],
    ['paused', 'idle', '已暂停', { paused: true, ...much, ...failed }, false],
    ['used_up', 'wait', '这个月的流量用到上限了，下个月 1 号接着用（按服务器的时间）', { ...much, ...failed }, false],
    ['used_up', 'wait', '今天的流量用到上限了，过了零点接着用（按服务器的时间）', { usedDay: 2 * GB, usedMonth: 2 * GB, ...failed }, false],
    ['offline', 'off', '手机不在线', { usedDay: 2 * GB - 1, ...failed }, false],
    ['failed', 'off', '用不了：手机上的 VPN 挡住了', failed],
    ['failed', 'off', '用不了：手机没有说明原因', { state: 'failed', why: 'later' }],
    ['starting', 'wait', '正在启动…', { state: 'starting' }],
    ['ready', 'on', '正在使用', { state: 'ready' }],
    ['idle', 'on', '待命，有设备要用时自动开始', {}],
    ['idle', 'on', '待命，有设备要用时自动开始', { state: 'unknown' }],
    ['idle', 'on', '待命，有设备要用时自动开始', { state: 'later' }],
  ]) {
    const state = shareState(phone(...device));
    assert.deepEqual(state.slice(0, 3), [word, look, text]);
    assert.equal(!!state[3], !['starting', 'ready', 'idle'].includes(word), `${word}: what to do, if there is anything to do`);
  }
  assert.match(shareState(phone({}, false, Date.now() - 60_000))[2], /^手机不在线，上次联系 (昨天 )?\d\d:\d\d$/);
  const [there, away] = [true, false].map(online => shareState(phone({ on: false }, online))[3]);
  assert.equal(away, `手机现在不在线。等它连上以后，${there}`, 'before that there is no switch in the app');
});

test('several phones: the one to know about', () => {
  const word = (...phones) => shareWord(phones);
  assert.equal(word(), '');
  assert.equal(word(phone({ on: false })), '没有打开');
  assert.equal(word(phone({ on: null }), phone({ paused: true })), '已暂停');
  assert.equal(word(phone({ on: false }), phone()), '待命');
  assert.equal(word(phone(), phone({ state: 'ready' })), '正在使用');
  const failed = phone({ state: 'failed', why: 'no_mobile' });
  assert.equal(word(phone({ state: 'ready' }), phone({ usedDay: 3 * GB })), '1 台用到上限了');
  assert.equal(word(phone({ state: 'ready' }), phone({}, false)), '1 台手机不在线');
  assert.equal(word(phone(), failed, phone({}, false), failed), '2 台用不了');
  assert.equal(word(failed), '用不了');
  assert.equal(word(phone({}, false), phone({}, false)), '手机不在线');
});

test('while another number is being tried out that is all there is to say', () => {
  const choosing = phone({ choice: { line: 1, state: 'going', why: null, at: 1 }, state: 'failed', why: 'no_signal', paused: true, usedDay: 3 * GB }, false);
  assert.deepEqual(shareState(choosing), ['choosing', 'wait', '正在换号码…', '']);
  assert.equal(shareWord([choosing, phone({ state: 'ready' })]), '正在换号码');
  assert.equal(shareWord([choosing, phone({}, false)]), '1 台手机不在线');
  for (const state of ['done', 'failed']) assert.equal(shareState(phone({ choice: { line: 1, state, why: null, at: 1 } }))[0], 'idle');
  assert.equal(shareState(phone({ choice: { line: 1, state: 'going', why: null, at: 1 }, on: false }))[0], 'off', 'it has been switched off in the meantime');
});

test('why the number has not been changed: every reason of the contract has words that fit', () => {
  const before = ['old', 'off', 'offline', 'no_sim', 'no_mobile', 'roaming', 'no_roaming', 'in_call', 'denied', 'calls_off', 'calls_wifi', 'calls_debugging', 'calls_failed'];
  const after = ['no_signal', 'blocked', 'vpn', 'crashed'], words = [...before, ...after], texts = words.map(noChoiceText);   // after it has been tried
  assert.equal(new Set(texts).size, words.length);
  for (const [i, text] of texts.entries()) {
    assert.match(text.replaceAll('Wi-Fi', ''), /^[^a-z_]+。$/, words[i]);
    assert.equal(text.includes('已经换回原来的号码'), after.includes(words[i]), words[i]);
  }
  assert.equal(noChoiceText('calls_pair'), noChoiceText('calls_debugging'));
  for (const word of ['later', 'toString', null]) assert.equal(noChoiceText(word), '手机没有说明原因。请直接在手机的系统设置里换。');
});

test('what has come of it: a while if it has worked, and the rest of the day if not', () => {
  const now = Date.now(), name = '+852\u00a06000\u00a00000', midnight = new Date().setHours(0, 0, 0, 0);
  assert.equal(choiceText({ state: 'done', why: null, at: now - 1000 }, name), `换好了，现在用的是 ${name} 的流量。`);
  assert.equal(choiceText({ state: 'done', why: null, at: now - 61_000 }, name), '');
  assert.match(choiceText({ state: 'failed', why: 'blocked', at: now }, name), /^\d\d:\d\d 没有换成 \+852\u00a06000\u00a00000：用这个号码上不了网。手机已经换回/);
  assert.match(choiceText({ state: 'failed', why: 'no_answer', at: now }, name), /^\d\d:\d\d 不知道有没有换成 \+852\u00a06000\u00a00000：手机没有回应。.*请让它连上 Wi-Fi。$/, 'nobody knows that it has failed');
  assert.equal(choiceText({ state: 'failed', why: 'blocked', at: midnight - 1 }, name), '');
  assert.equal(choiceText({ state: 'going', why: null, at: now }, name), '');
});

test('the last site that a device did not get to: only today, and also if the device is gone', () => {
  const now = Date.now(), yesterday = new Date().setHours(0, 0, 0, 0) - 1;
  assert.match(notOpened({ why: 'no_site', at: now }, 'MacBook'), /^\d\d:\d\d “MacBook”有一个网站没有打开：网站连不上。$/);
  assert.match(notOpened({ why: 'no_signal', at: now }), /^\d\d:\d\d 有一个网站没有打开：手机拿不到移动网络。$/);
  assert.match(notOpened({ why: 'later', at: now }, 'MacBook'), /：手机没有说明原因。$/);
  assert.equal(notOpened({ why: 'no_site', at: yesterday }, 'MacBook'), '');
});

test('what a test has shown', () => {
  const address = '203.0.113.77', wifi = '198.51.100.9', worked = { why: null, address, wifi, via: 'wifi' };
  assert.equal(testedText(worked), '走的是手机流量，不是 Wi-Fi：两个地址不一样。');
  for (const missing of [{ wifi: null }, { wifi: '' }, { address: '' }]) assert.equal(testedText({ ...worked, ...missing }), '成功了，但是有一个地址现在不知道，没法对比。');
  assert.match(testedText({ ...worked, wifi: address }), /^两个地址一样/);
  assert.match(testedText({ ...worked, wifi: address, via: 'mobile' }), /^走的是手机流量。手机现在没有可用的 Wi-Fi/);
  assert.match(testedText({ ...worked, why: 'no_mobile' }), /^没有成功：手机没有移动网络。请/);
  assert.equal(testedText({ ...worked, why: 'later' }), `没有成功：${UNKNOWN}`);
});

test('how much: never more than it is', () => {
  for (const [bytes, text] of [[0, '0 MB'], [1, '不到 1 MB'], [999_999, '不到 1 MB'], [1e6, '1 MB'], [999_999_999, '999 MB'], [GB, '1 GB'], [1.239 * GB, '1.23 GB'], [2 * GB - 1, '1.99 GB'], [2 * GB, '2 GB'], [1e15, '1000000 GB']]) assert.equal(sizeText(bytes), text);
});

test('a limit: in GB, as people type it, and only what the server takes', () => {
  for (const [text, bytes] of [['2', 2 * GB], [' 20 ', 20 * GB], ['0.5', GB / 2], ['0,5', GB / 2], ['１．５', 1.5 * GB], ['.5', GB / 2], ['0.01', 1e7], ['1000000', 1e15]]) assert.equal(limitOf(text), bytes, text);
  for (const text of ['', ' ', '0', '-2', '0.009', '1000001', '2 GB', 'abc', '1e999', 'NaN', '2.5.1']) assert.ok(Number.isNaN(limitOf(text)), text);
});
