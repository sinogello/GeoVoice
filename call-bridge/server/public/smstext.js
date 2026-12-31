// Wording, dates, the verification code and the number of parts of an SMS. No DOM, no network.

const WORD = /验证码|校验码|驗證碼|动态码|動態碼|动态密码|動態密碼|确认码|確認碼|认证码|認證碼|激活码|随机码|一次性密[码碼]|短信密码|登[录錄]码|安全码|安全碼|取件码|取货码|提货码|verification code|security code|passcode|one[- ]time (?:password|pin|code)|\bOTP\b|\bPIN\b|\bcode\b/giu;
// What stands right before or after a number that is not a code: card tails, money, dates, times, service numbers.
const NOT_BEFORE = /(?:尾号|尾號|尾数|尾數|末四位|后四位|後四位|账号|帐号|賬號|戶口|卡号|卡號|ending(?: in| with)?|\*+|x{2,}|[￥¥$€£]|HKD|RMB|CNY|USD|人民币|人民幣|港币|港幣|金额|金額|电话|電話|致电|致電|客服|热线|熱線|订单号?|訂單號?|编号|編號)[\s:：為为是]*$/iu;
const NOT_AFTER = /^\s*(?:元|年|月|日|号楼|分钟|分鐘|分|秒|小时|小時|天|次|位|条|條|min|sec|hour|day|%|[.,]\d)/iu;
// How much of an SMS counts, and how much on either side of a number. Anybody can send one that is long and made so that these patterns take
// seconds for all of it, and meanwhile the page would stand still.
const LOOKS = 1000, AROUND = 40;

/** The verification code in an SMS, or null. The button shows what it copies, so a wrong guess is seen before it is used. */
export function findCode(raw) {
  // Full-width digits, letters and colons only: normalize() would also turn ， into a comma, and 123456，5分钟 into an amount.
  const text = raw.slice(0, LOOKS).replace(/[\uff10-\uff1a\uff21-\uff3a]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const words = [...text.matchAll(WORD)].map(m => [m.index, m.index + m[0].length]);
  let best = null;
  // Han characters may touch the digits (验证码123456), Latin letters may not.
  for (const m of text.matchAll(/(?<![A-Za-z0-9.,/+*-])(?:[A-Z]{1,3}-)?(?:\d{3}[- ]\d{3}|\d{4,8}|\d{1,3}(?:-\d{1,5}){1,3}|(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{4,8})(?![A-Za-z0-9+*/-]|\.\d|,\d{3}(?!\d)|:\d)/g)) {
    const start = m.index, end = start + m[0].length;
    if (end === LOOKS && raw.length > LOOKS) continue; // perhaps only its beginning
    if (NOT_BEFORE.test(text.slice(Math.max(0, start - AROUND), start)) || NOT_AFTER.test(text.slice(end, end + AROUND))) continue;
    // Nearest to a keyword; a number after the word beats one before it, digits beat letters.
    const far = Math.min(...words.map(([a, b]) => (start >= b ? start - b : a >= end ? (a - end) * 2 + 4 : 0))) + (/[A-Z]\d|\d[A-Z]/.test(m[0]) ? 40 : 0);
    if (far <= 80 && (!best || far < best.far)) best = { far, code: m[0] };
  }
  if (!best) return null;
  return /^\d{3}[- ]\d{3}$/.test(best.code) ? best.code.replace(/[- ]/, '') : best.code.replace(/^[A-Z]{1,3}-(?=\d{4,8}$)/, '');
}

export const MAX = 1000;

/** What stands over the field while an SMS gets long. */
export function lengthText({ length }) {
  if (length > MAX) return `${length} 字，最多只能发 ${MAX} 字`;
  if (length < 60) return '';
  return length > 70 ? `${length} 字，分 ${Math.ceil(length / 67)} 条` : `${length} 字`;
}

const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const date = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' });
const full = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const midnight = at => new Date(at).setHours(0, 0, 0, 0);

export const clock = at => time.format(at);
/** 今天, 昨天, 12月27日星期日, 2025年12月27日. The year only if it is long ago: early in January it would stand at almost everything. */
export function day(at, now = Date.now()) {
  const days = Math.round((midnight(now) - midnight(at)) / 864e5);
  return days === 0 ? '今天' : days === 1 ? '昨天' : (days < 300 || new Date(at).getFullYear() === new Date(now).getFullYear() ? date : full).format(at);
}
/** The shortest that is clear: 14:02, 昨天, 12月27日 */
export const when = (at, now = Date.now()) => (midnight(at) === midnight(now) ? clock(at) : day(at, now).replace(/星期.$/, ''));
/** With the day, unless that is the day of `now`: 14:02, 昨天 14:02 */
export const moment = (at, now = Date.now()) => (midnight(at) === midnight(now) ? clock(at) : `${when(at, now)} ${clock(at)}`);

/** How long something is still good, in seconds. */
export const leftText = s => (s > 0 ? `还有 ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '已过期');

/** The time of an SMS. One that waited somewhere says so: a code in it may be too old. */
export function timeText({ at, sentAt }) {
  if (!sentAt || at - sentAt <= 600_000) return clock(at);
  return `${midnight(at) === midnight(sentAt) ? '' : `${when(sentAt)} `}${clock(sentAt)} 发出，${clock(at)} 才收到`;
}

// Why an SMS did not go out: words of the server and of the phone.
const WHY = {
  phone_offline: '那台手机不在线',
  removed: '那台手机已经从网页上移除',
  expired: '手机拿到时已经太晚了',
  no_line: '这张卡不在手机里了',
  no_permission: '那台手机上的“通信中转”没有发短信的权限',
  bad_number: '号码不对',
  emergency_number: '不能给紧急号码发短信',
  short_number: '这个短号码要在手机上点确认才能发，请直接用那台手机发',
  limit: '手机限制了发送数量，请过一会儿再试',
  no_service: '那台手机没有信号',
  radio_off: '那台手机开着飞行模式',
  rejected: '运营商拒绝了，可能是欠费或者号码不对',
  other: '手机没有说明原因，可能是欠费、号码不对或者没有信号',
};

// Nothing was stored: the reasons of sms.rejected.
const REFUSED = {
  bad_number: '号码不对。只能有数字，开头可以加 +，长度 3 到 20 位。',
  emergency_number: '这里不能给紧急号码发短信。有紧急情况，请直接拿手机。',
  short_number: '这个短号码要在手机上点确认才能发，请直接用那台手机发。',
  wrong_line: '号码和选的卡对不上。内地手机号前面请加 +86，香港号码前面请加 +852。',
  bad_text: '短信是空的，或者超过 1000 个字。',
  no_line: '选的卡现在不在手机里，请重新选。',
  cannot_send: '那台手机上的“通信中转”没有发短信的权限。请在那台手机上打开“通信中转”，允许发短信。',
  phone_offline: '那台手机现在不在线。',
  rate_limited: '发送次数到上限了（每小时 60 条，每天 200 条，长短信按几条算），请稍后再试。',
  no_room: '服务器上存的短信满了。请让管理员调高上限。',
  too_old: '一直连不上服务器。',
};
export const refusedText = reason => `没有发出去：${Object.hasOwn(REFUSED, reason) ? REFUSED[reason] : '服务器没有接受，请再试一次。'}`;

const SETTLES = 600_000;   // nothing takes longer than this, so whoever has not said anything by then will not
const UNSURE = ['不确定有没有发出去。再发一次，对方可能收到两条。', 'bad', ['again']];

/**
 * What stands under an SMS from the page. `m` is one of the server's, or an entry of the outbox: state 'waiting', or 'refused' with the reason in `error`.
 * @returns {[text: string, tone: ''|'bad', actions: string[]]}
 */
export function stateText({ state, error, at }, now = Date.now()) {
  if (state === 'sent') return ['已发送', '', []];
  if (state === 'delivered') return ['已送达', '', []];
  if (state === 'refused' && error !== 'id_used') return [refusedText(error), 'bad', ['again', 'delete']];
  if (state === 'failed') {
    const [, word, number] = /^(\w*)(?::(-?\d+))?/.exec(error ?? '');
    if (word === 'partial') return ['只发出去一部分，对方收到的可能不完整。', 'bad', ['again']];
    const known = Object.hasOwn(WHY, word) ? word : 'other';
    return [`没有发出去：${WHY[known]}${number && ['other', 'rejected'].includes(known) ? `（代码 ${number}）` : ''}。`, 'bad', ['again', 'delete']];
  }
  if (state === 'unknown' || state === 'refused' || now - at > SETTLES) return UNSURE;
  return ['正在发送…', '', []];
}

const NO_CALLS = '不能用它打电话，打给它的电话也不会提醒你。';
const AT_THE_PHONE = `${NO_CALLS}请在这台手机上打开“通信中转”，按“打电话”那一栏的提示做。`;

// What the phone reports about itself, as something to do. The last one only this page knows, by the version of the app.
const PROBLEM = {
  no_receive: '收不到新短信：“通信中转”没有接收短信的权限。请在这台手机上打开“通信中转”，允许短信权限。',
  no_send: '不能用它发短信：“通信中转”没有发短信的权限。请在这台手机上打开“通信中转”，允许短信权限。',
  no_phone: '看不到手机里有哪些卡：请在这台手机上打开“通信中转”，允许电话权限。',
  battery: '系统可能会让“通信中转”停下来。请在这台手机上打开“通信中转”，点“不限制电池优化”。',
  otp: '验证码短信照常能收到。只有两种 Android 17 会扣下，要在手机上看：最后一行是“@网站 #123456”的，和末尾带应用标记的。',
  telegram: '转发到 Telegram 已经失败了 10 分钟以上。请看看这台手机的网络或 VPN。新短信在这里仍然能看到。',
  crashed: '“通信中转”在过去一天里出过错，会自己暂停 2 小时。请在这台手机上打开它看一下。',
  calls_off: '只能收发短信。想用它打电话，就在这台手机的“通信中转”里开启“打电话”。',
  calls_wifi: `${NO_CALLS}请让它连上一次 Wi-Fi：手机重启以后，拨号程序要有 Wi-Fi 才能启动，之后用流量也可以。`,
  calls_debugging: AT_THE_PHONE,
  calls_pair: AT_THE_PHONE,
  calls_failed: AT_THE_PHONE,
  calls_old: `${NO_CALLS}请把这台手机上的“通信中转”更新到 3.0 或更高版本，再开启里面的“打电话”。`,
};
export const problemText = word => (Object.hasOwn(PROBLEM, word) ? PROBLEM[word] : '“通信中转”报告了一个问题，请在这台手机上打开它看一下。');
