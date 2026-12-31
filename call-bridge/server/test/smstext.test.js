// The verification code in an SMS, for the button on the page and for the notification on the iPhone. All of these are made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findCode } from '../public/smstext.js';

const LONGEST = 255 * 67; // characters: as many parts as an SMS can have

test('the code in an SMS', () => {
  for (const [text, code] of [
    ['【商店】验证码：123456，请勿告诉他人。', '123456'],
    ['123456（登录验证码，10分钟内有效），请勿泄露', '123456'],
    ['【银行】您尾号1234的卡正在支付888.00元，动态密码 654321，切勿告知他人。', '654321'],
    ['【银行】验证码 938271，您正在进行转账1000元，收款人尾号5566。', '938271'],
    ['【银行】一次性密碼為 582910，用於港幣5,000.00轉賬至戶口 1234***789。', '582910'],
    ['【驿站】您的包裹已到，取件码 3-2-1008，请于20:00前取件。', '3-2-1008'],
    ['【快递】取件码：A1B2C3，24小时内免费。', 'A1B2C3'],
    ['验证码：１２３４５６，请尽快使用', '123456'],
    ['Your code: 482-913\nDo not share it', '482913'],
    ['G-385921 is your verification code.', '385921'],
    ['OTP 582910 for HKD1,234.00 at a store with card ending 4321.', '582910'],
    ['明天下午3点在2024号房间见', null],
    ['您尾号8842的卡支出人民币5000元，余额12034.55元。', null],
    ['请勿把验证码告诉任何人，客服电话 95588。', null],
    ['', null],
  ]) assert.equal(findCode(text), code, text);
});

test('a long SMS: its beginning counts, and a number that is cut there does not', () => {
  const code = '验证码 654321';
  assert.equal(findCode(`${code}。${'这里还有很多字。'.repeat(500)}`), '654321');
  for (const [before, found] of [[989, '654321'], [990, null], [995, null], [1000, null]]) assert.equal(findCode(`${' '.repeat(before)}${code}${' '.repeat(50)}`), found, `after ${before} characters`);
  assert.equal(findCode(`${' '.repeat(990)}${code}`), '654321', 'nothing is cut if nothing follows');
});

// Anybody who knows the number can send these. Without a limit the first one would keep the page busy for a quarter of a minute.
test('no SMS keeps the page busy', () => {
  for (const part of ['*'.repeat(3000) + '1234 '.repeat(600), '*', '* ', ' ', 'x', 'X1', '1', '1234 ', '1-', '12-34-', '验证码', '验证码 1234 ', '尾号', '尾号 *', 'code ', '￥', '：', 'A', '１']) {
    const text = `验证码${part.repeat(Math.max(1, LONGEST / part.length))}123456`, start = performance.now();
    findCode(text);
    assert.ok(performance.now() - start < 500, `${part.slice(0, 20)}: ${Math.round(performance.now() - start)} ms`);
  }
});
