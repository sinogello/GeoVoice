import { createPrivateKey } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHash } from './auth.js';

const REQUIRED = ['PUBLIC_ORIGIN', 'PHONE_TOKEN_HASH', 'TURN_SECRET', 'TURN_HOST', 'STATE_DIRECTORY'];

// Milliseconds. The tests shorten them through TIMERS, a JSON object with the same names.
const TIMERS = {
  ping: 15_000,
  silent: 40_000,
  connecting: 20_000, // the phone itself gives up after 15 s; this is for a phone that does not
  clientWait: 20_000,
  phoneWait: 30_000,
  report: 3_000, // after the first hello on a new connection, for naming the call that the phone still has
  hangup: 8_000, // how long the phone may take to confirm a hang-up
  callLimit: 2 * 3600_000,
  offline: 60_000, // a phone with the app counts as online for this long after its last request
  tooOld: 60_000, // an SMS that a page has had for longer without being able to deliver it does not go out any more
  unfetched: 60_000, // nor one that no phone has fetched in this time,
  expiry: 5 * 60_000, // nor one that the phone has not got round to
  sweep: 10_000, // how often to look for those that nobody has fetched
  tidy: 60_000, // how often the database is written anew, if something has been deleted
  code: 10 * 60_000, // how long a pairing code is good for,
  loginTicket: 10 * 60_000, // a ticket for another device of somebody who is logged in,
  userTicket: 7 * 24 * 3600_000, // and one that the admin has given to somebody
  proof: 10_000, // how long a page may take to prove that it has the key of its device,
  outdated: 2_000, // and how long until one that does not answer is taken for one from before there were keys
  untouched: 5 * 24 * 3600_000, // after so long without a tap Safari may have deleted that key
  answer: 20_000, // how long a phone may take to say what has become of an answer; it gives up after 15 s, or 10 s after it has asked Android
  barkTry: 5_000, // how long Apple may take for one notification,
  barkAgain: 1_000, // the pause before the next try, twice as long after the second one,
  barkRing: 30_000, // and how long the iPhone rings for one of them
  shareGap: 10_000, // between two numbers that wake the same phone
  shareTest: 25_000, // how long a page waits for what comes of its test
  shareStart: 60_000, // so long after the start a phone that has not been here yet does not count as away
  shareRetry: 500, // the pause before the next try to reach the relay, up to ten times as long after the later ones
  shareAway: 10_000, // so long the relay has to be gone before the pages say so: a restart takes a moment
  shareNews: 1_000, // what the relay says gets to the pages once in this time: a client can fail a hundred times in it
  simChoice: 180_000, // how long a phone may take to change its SIM, with trying the new one and going back: without Wi-Fi it cannot say anything before
  simQuiet: 10_000, // and until so long after that it is no news that a client has not reached a site
};

// How often, and how much. The tests set them through LIMITS, in the same way.
const LIMITS = {
  smsHour: 60, // in parts, because that is what they cost
  smsDay: 200,
  guesses: 1000, // at the pairing codes, by everybody together
  // What one user can take up of the server. All of it is far more than anybody needs, and without it one of them could stop it for the others.
  work: 2000, // milliseconds in 20 seconds that the server works for them
  syncs: 120, // of one phone in a minute,
  allSyncs: 600, // and of all their phones
  bodies: 20, // that are on their way at the same time, each of 1 MB at most
  messages: 1500, // in a minute, from all their pages, and as many from all their call programs
  pushes: 1500, // about SMS in a minute: a phone that has been away for long comes back with a thousand
  pages: 30, // open at the same time
  logins: 50,
  phones: 50, // also those that have been removed, because old messages point to them
  lines: 200, // of one phone, also those of SIMs that it has no more
  shareClients: 20, // of one phone: the devices that go online through it
  calls: 5000, // the older ones are deleted
  stored: 500e6, // bytes of SMS, also of those that have been deleted: a file of that size does not get smaller
};

// The key as in the .p8 file of Apple, without its first and last line.
function parseKey(text) {
  try {
    return createPrivateKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    return null;
  }
}

export function loadConfig(env) {
  const missing = REQUIRED.filter(name => !env[name]);
  if (missing.length) throw new Error(`缺少环境变量 ${missing.join('、')}`);

  const origin = URL.parse(env.PUBLIC_ORIGIN);
  const phoneTokenHash = parseHash(env.PHONE_TOKEN_HASH);
  const barkKey = env.BARK_KEY ? parseKey(env.BARK_KEY) : null; // without it the page does not offer Bark
  const timers = { ...TIMERS, ...JSON.parse(env.TIMERS || '{}') };
  const limits = { ...LIMITS, ...JSON.parse(env.LIMITS || '{}') };
  const checks = {
    PUBLIC_ORIGIN: /^https?:$/.test(origin?.protocol),
    PHONE_TOKEN_HASH: phoneTokenHash,
    BARK_KEY: !env.BARK_KEY || barkKey?.asymmetricKeyType === 'ec',
    TIMERS: Object.entries(timers).every(([name, ms]) => name in TIMERS && ms > 0),
    LIMITS: Object.entries(limits).every(([name, max]) => name in LIMITS && max > 0),
  };
  const wrong = Object.keys(checks).filter(name => !checks[name]);
  if (wrong.length) throw new Error(`环境变量格式不对 ${wrong.join('、')}`);

  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || '127.0.0.1',
    origin: origin.origin,
    phoneTokenHash,
    oldKey: env.SESSION_SECRET && env.ACCESS_CODE_HASH ? env.SESSION_SECRET + env.ACCESS_CODE_HASH : null, // for cookies from the time of the access code
    turnSecret: env.TURN_SECRET,
    turnHost: env.TURN_HOST,
    barkKey,
    barkHost: env.BARK_HOST || 'https://api.push.apple.com',
    shareSocket: env.SHARE_SOCKET || null, // where the relay listens; without it nobody can share mobile data
    publicDir: env.PUBLIC_DIR || fileURLToPath(new URL('public', import.meta.url)),
    timers,
    limits,
    database: path.join(env.STATE_DIRECTORY, 'sms.db'), // systemd sets it to /var/lib/callbridge
  };
}
