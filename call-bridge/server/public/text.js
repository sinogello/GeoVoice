// All wording that depends on a state or a reason.
import { pretty } from './number.js';
import { inApp } from './host.js';

const STATE = {
  mic: '正在打开麦克风，有提示请点“允许”…',
  asking: '正在联系手机…',
  connecting: '正在接通语音，还没有拨号…',
  dialing: '正在拨号…',
  ringing: '对方响铃中…',
  active: '通话中',
  ending: '正在挂断…',
};

const TEST_STATE = {
  connecting: '正在接通语音…',
  active: '测试中',
  ending: '正在结束…',
};

const REASON = {
  local_hangup: '已挂断。',
  remote_hangup: '对方已挂断，也可能是有人在手机上挂断的。',
  no_answer: '没有人接听。',
  not_connected: '没有接通。可能是对方占线、号码不对，或者那台手机没有信号。',
  rtc_failed: '和手机之间的语音没有接通，电话没有拨出。请检查网络后再试。',
  phone_busy: '手机正在通话，请稍后再试。',
  phone_offline: '拨号手机不在线，不能拨号。要怎么做，请看“设置”里的“手机”。',
  phone_lost: '手机和服务器失去联系，不确定电话有没有拨出。请看一下那台手机。',
  client_lost: '这个页面断线太久，通话已自动挂断。',
  bad_number: '号码不对。只能有数字，开头可以加 +，长度 3 到 20 位，不能有 * 和 #。',
  emergency_number: '这里不能拨打紧急号码。有紧急情况，请直接拿手机拨打。',
  call_in_progress: '已经有一个通话在进行，一次只能打一个。',
  no_sim: '这张卡不在手机里了，请重新选。',
  rate_limited: '拨打次数到上限了（每小时 20 次，每天 100 次），请稍后再试。',
  time_limit: '通话满 2 小时，已自动挂断。',
  error: '出错了，电话没有打成。请再试一次。',
  // Only this page can know these two.
  no_reply: '服务器没有回应，请再试一次。',
  no_voice: '这个浏览器没能启动语音，没有拨出电话。请刷新网页再试，还不行就换一个浏览器。',
};

const AFTER_DIALING = {
  rtc_failed: '和手机之间的语音断了，通话已自动挂断。',
  phone_lost: '手机和服务器失去联系。正常情况下它已经自己挂断，保险起见，请看一下那台手机是不是还在通话。',
  error: '出错了，通话已结束。',
};

// A call that has come in and was to be taken here, as long as it was not on.
const ANSWERING = {
  missed: '对方已经挂断，没有接上。',
  taken: '已经在手机上接了。',
  rejected: '已拒接。',
  call_in_progress: '已经在另一个网页上接了。',
  rtc_failed: '和手机之间的语音没有接通，电话没有接起来。请检查网络；如果还在响，可以再接一次。',
  phone_busy: '那台手机正在通话，电话没有接起来。',
  phone_lost: '手机和服务器失去联系，不确定电话有没有接起来。请看一下那台手机。',
  error: '出错了，电话没有接起来。',
  no_reply: '服务器没有回应，没有接上。如果还在响，请再接一次。',
  no_voice: '这个浏览器没能启动语音，电话没有接起来。请刷新网页再试，还不行就换一个浏览器。',
};

const TEST = {
  local_hangup: '测试已结束。',
  remote_hangup: '测试在手机上被结束了。',
  rtc_failed: '和手机之间的语音没有接通，或者中途断了。请检查网络后再试。',
  phone_busy: '手机正在通话，现在不能测试。',
  phone_offline: '拨号手机不在线，不能测试。要怎么做，请看“设置”里的“手机”。',
  phone_lost: '手机和服务器失去联系，测试已结束。',
  client_lost: '这个页面断线太久，测试已自动结束。',
  time_limit: '测试时间到上限，已自动结束。',
  error: '出错了，测试没有完成。请再试一次。',
};

const pick = (table, key) => (Object.hasOwn(table, key) ? table[key] : '');

export const nameOf = number => (number ? pretty(number) : '未知号码');

export const stateText = ({ mode, dir, state }) => (mode === 'test' && pick(TEST_STATE, state)) || (dir === 'in' && state === 'connecting' ? '正在接通…' : pick(STATE, state));

export function reasonText(reason, { mode = 'sim', dir = 'out', dialled = false, model } = {}) {
  const text = (mode === 'test' && pick(TEST, reason)) || (dialled && pick(AFTER_DIALING, reason)) || (dir === 'in' && pick(ANSWERING, reason)) || pick(REASON, reason)
    || '通话已结束，手机没有说明原因。';
  return model ? text.replace('那台手机', () => `“${model}”`) : text;   // with several phones it has to be clear which one to look at
}

// The chosen phone is not connected, but others are. If this page has never seen it, it has no name, and it may even be there, only with another id.
export const offlineText = ({ model }) => (model ? `“${model}”不在线，没有拨出。请在绿色按钮下面换一个号码。它要怎么处理，请看“设置”里的“手机”。`
  : '上次用的号码现在用不了，没有拨出。请在绿色按钮下面重新选一个。');

// A call that has come in and is not on this page: what goes on with it,
export const theirText = ({ state, by, number }) => `${!by ? '来电' : state === 'active' ? '另一个网页通话中' : '另一个网页正在接听'} · ${nameOf(number)}`;

// why there cannot be another one,
export const busyText = ({ by }) => `一次只能有一个通话。请等它结束，或者先${by ? '挂断' : '拒接'}。`;

const CAME_IN = {
  missed: '没有人接。',
  taken: '已经在手机上接了。',
  rejected: '已拒接。',
};

// and how it ended. Nothing about one that only rang and got lost together with its phone: it is offered again if it still rings.
export function theirEnd({ by, activeAt, number }, reason, model) {
  const it = `${nameOf(number)}${number ? ' ' : ''}的来电`;
  if (Object.hasOwn(CAME_IN, reason)) return it + CAME_IN[reason];
  if (!by) return '';
  if (reason === 'phone_lost') return reasonText(reason, { dialled: true, model });
  return activeAt ? '另一个网页的通话已结束。' : `${it}没有接起来。`;
}

// A call in the list of the last ones: what became of it if it never was on,
const NOT_ON = {
  in: { missed: '未接', rejected: '已拒接', local_hangup: '已拒接', taken: '在手机上接听' },
  out: { no_answer: '无人接听', not_connected: '没有接通', local_hangup: '已取消' },
};

export function becameText({ dir, activeAt, endedAt, reason }) {
  if (!activeAt) return pick(NOT_ON[dir], reason) || (dir === 'in' ? '没有接通' : '没有打成');
  const s = Math.max(1, Math.floor((endedAt - activeAt) / 1000)), h = Math.floor(s / 3600), min = Math.floor(s / 60) % 60;
  return [h && `${h} 小时`, min && `${min} 分`, !h && s % 60 && `${s % 60} 秒`].filter(Boolean).join(' ');
}

// and for VoiceOver, what the symbol shows.
export const missedOne = ({ dir, reason }) => dir === 'in' && reason === 'missed';
export const kindText = call => (missedOne(call) ? '未接来电' : call.dir === 'in' ? '来电' : '去电');
// Why a ticket has not let anybody in.
const TICKET = {
  wrong: '登录码不对，或者后来又发过新的。',
  used: '这个登录码已经用过了，每个只能用一次。如果不是你用的，请告诉管理员。',
  expired: '这个登录码已经过期，请换一个新的。',
};
export const ticketText = reason => pick(TICKET, reason) || TICKET.wrong;

// Problems only this page can see.
export const LOCAL = {
  no_webrtc: '这个浏览器的网页通话功能（WebRTC）被关掉了，打不了电话，短信不受影响。多半是某个扩展关的：请在扩展里放行这个网站，再刷新网页；或者换一个浏览器。',
  cannot_answer: '在这里接不了：这个浏览器的网页通话功能（WebRTC）被关掉了，多半是某个扩展关的。请在扩展里放行这个网站，再刷新网页；或者换一个浏览器。',
  unreachable: '连不上服务器，请检查网络后再试。',
  not_yet: '还没有连上服务器。等绿色按钮下面出现号码以后，请再按一次。',
  server_lost: '和服务器的连接断了，这次没有拨出。请再试一次。',
  gone: '断线期间，通话已经结束。',
  over: '这个来电已经结束。',
  not_taken: '还没有接：',
  which_sim: '请先在绿色按钮下面选择用哪个号码打。',
  other_call: '还有一个通话没有结束，点这里处理。',
  reconnecting: '和服务器的连接断了，正在重连…',
  cancelled: '已取消，没有拨出。',
  unconfirmed: '这边已经挂了，但手机还没有确认。如果它还在通话，大约 20 秒内会自动挂断。',
  test_unconfirmed: '这边已经结束测试，但手机还没有确认。',
  logged_out: '这台设备的登录已经结束，请用新的登录码登录。',
  logged_out_in_call: '这台设备的登录已经结束，通话会自动挂断。请用新的登录码登录。',
  no_key: '服务器没有认出这台设备的密钥。请先重新打开试一次，还是不行，再用新的登录码登录。',
};

export function micText(error) {
  if (!navigator.mediaDevices?.getUserMedia) return '这个浏览器不能使用麦克风。请用 Safari 或 Chrome 打开，网址要以 https 开头。';
  if (error?.name === 'NotAllowedError') return inApp ? '没有麦克风权限。请到“系统设置”→“隐私与安全性”→“麦克风”里打开 GeoVoice，再试一次。'
    : '没有麦克风权限。请在浏览器的“网站设置”里把麦克风改成“允许”，再试一次。';
  if (error?.name === 'NotFoundError') return '没有找到麦克风。';
  return '麦克风打不开，可能正被别的应用占用。';
}
