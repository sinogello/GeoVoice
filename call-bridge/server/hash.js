// node hash.js < file    the hash of the phone token, as PHONE_TOKEN_HASH
import { hashSecret } from './auth.js';

if (process.stdin.isTTY) console.error('输入手机令牌，回车后按 Ctrl-D。');
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const token = input.trim();
if (!token) {
  console.error('没有读到内容');
  process.exit(1);
}
console.log(hashSecret(token));
