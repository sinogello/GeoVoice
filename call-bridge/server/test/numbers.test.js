import assert from 'node:assert/strict';
import { test } from 'node:test';
import { destination, isShort, smsParts, threadKey } from '../numbers.js';

const same = (key, ...forms) => forms.forEach(([address, country]) => assert.equal(threadKey(address, country), key, `${address} on ${country}`));

test('one thread for every way of writing the same number', () => {
  same('+8613800138000', ['13800138000', 'cn'], ['+8613800138000', 'cn'], ['+8613800138000', 'hk'], ['+8613800138000', ''], ['8613800138000', 'cn'],
    ['8613800138000', 'hk'], ['008613800138000', 'cn'], ['+86 138 0013 8000', 'cn'], ['138-0013-8000', 'cn'], ['\u202a+86 138 0013 8000\u202c', 'hk']);
  same('+85291234567', ['91234567', 'hk'], ['+85291234567', 'hk'], ['+85291234567', 'cn'], ['85291234567', 'hk'], ['85291234567', 'cn'], ['0085291234567', 'cn'], ['9123 4567', 'hk'],
    ['+852 9123-4567', 'cn']);
  same('+85223456789', ['23456789', 'hk'], ['+85223456789', '']); // a landline
});

test('what is not certain stays as it came', () => {
  for (const [address, country] of [
    ['13800138000', 'hk'], ['13051234567', 'hk'], ['13800138000', ''], // could be +1 305 123 4567 with the plus lost
    ['91234567', 'cn'], ['91234567', ''],
    ['+13051234567', 'cn'], ['+447700900123', 'hk'], ['+85361234567', 'hk'], ['+886912345678', 'cn'],
    ['01055501234', 'cn'], ['+861055501234', 'cn'],
    ['12345678901234567890', 'cn'], ['12800138000', 'cn'], ['1380013800', 'cn'], ['138001380001', 'cn'],
  ]) assert.equal(threadKey(address, country), address, `${address} on ${country}`);
});

test('service numbers and names keep their thread to themselves', () => {
  for (const address of [
    '95588', '955881', '10086', '1008611', '12306', '12381', '106', '1065802012345', '10655010123456789', '106575012345678', '10690012345678', '1069001234567812',
    '10690000123456789012', '1064912345678', '12520138001380001', '1833', '18501',
    'BANK', '#BANK', 'Apple', 'GOV.HK', 'China Mobile', '3HK', '未知', 'info@example.com', '+8695588', '8695588', '+8610690012345678', '8610690012345678', '+95588', '0095588',
  ]) for (const country of ['cn', 'hk', '']) assert.equal(threadKey(address, country), address);
  assert.equal(threadKey(' China  Mobile\u200b ', 'hk'), 'China Mobile');
  assert.equal(threadKey('', 'cn'), '');
});

test('an SMS goes to the international form, and not to a number that is no use on that line', () => {
  assert.equal(destination('13800138000', 'cn'), '+8613800138000');
  assert.equal(destination('91234567', 'hk'), '+85291234567');
  assert.equal(destination('+8613800138000', 'hk'), '+8613800138000');
  assert.equal(destination('13800138000', 'hk'), null);
  for (const hongKong of ['91234567', '23456789', '61234567']) assert.equal(destination(hongKong, 'cn'), null);
  for (const service of ['10086', '95588', '95012345', '96123456', '1069001234567812']) assert.equal(destination(service, 'cn'), service);
  assert.equal(destination('13800138000', ''), '13800138000');
});

test('numbers for which Android asks on the screen of the phone', () => {
  for (const [number, country] of [['1066', 'cn'], ['10661234567', 'cn'], ['10086', 'hk'], ['+1234', 'hk'], ['12345', '']]) assert.ok(isShort(number, country), number);
  for (const [number, country] of [['10086', 'cn'], ['95588', 'cn'], ['1069012345678', 'cn'], ['106601', 'hk'], ['+8613800138000', 'hk']]) assert.ok(!isShort(number, country), number);
});

test('what a text costs at most', () => {
  assert.deepEqual([0, 1, 70, 71, 134, 135, 1000].map(n => smsParts('字'.repeat(n))), [1, 1, 1, 2, 2, 3, 15]);
});
