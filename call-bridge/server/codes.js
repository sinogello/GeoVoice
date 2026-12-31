// The codes that bring a phone to its user: 8 digits, one for each user, and each for one phone.
import { randomInt } from 'node:crypto';
import { clientIp, clientNet } from './auth.js';
import { readJson, reply } from './http.js';
import { Limiter } from './limiter.js';

export function createCodes(config) {
  const guesses = new Limiter({ max: 5, ms: 10 * 60_000, perKey: true });
  const codes = new Map(); // user -> { digits, expiresAt, failures, phoneId }
  const good = code => code && Date.now() < code.expiresAt && code.failures < config.limits.guesses;
  const all = () => [...codes].filter(([, code]) => good(code));
  const taken = digits => all().some(([, code]) => code.digits === digits);

  // The same again while nobody has used it and it is good for a while.
  function ask(user) {
    let code = codes.get(user);
    if (!good(code) || code.phoneId || code.expiresAt - Date.now() < config.timers.code / 5) {
      codes.delete(user);
      code = { digits: '', expiresAt: Date.now() + config.timers.code, failures: 0, phoneId: null };
      do code.digits = String(randomInt(1e8)).padStart(8, '0'); while (taken(code.digits));
      codes.set(user, code);
    }
    return { code: code.digits, seconds: Math.round((code.expiresAt - Date.now()) / 1000) };
  }

  // Resolves to { user, phoneId, phone, model } if the code in the request is somebody's. Else it has been answered, and it resolves to null.
  // The code stays good for the same phone until it expires, because the answer with the token can get lost.
  async function check(req, res, isPhone) {
    // First of all, because nothing may wait between the look at the limit and the count: else many requests at once would slip past it.
    const body = await readJson(req, res, 4 * 1024);
    if (!body) return null;
    const from = clientNet(req), wait = guesses.wait(from);
    if (wait) return reply(res, 429, { 'Retry-After': Math.ceil(wait / 1000) }), null;
    const { code: digits, phoneId, phone, model } = body;
    if (typeof phoneId !== 'string' || !isPhone.test(phoneId)) return reply(res, 400), null;
    const [user, code] = all().find(([, code]) => code.digits === String(digits) && (!code.phoneId || code.phoneId === phoneId)) ?? [];
    if (code) {
      code.phoneId = phoneId;
      return { user, phoneId, phone, model };
    }
    if (all().length) { // otherwise there is nothing to guess, and nobody gets locked out
      guesses.add(from);
      all().forEach(([, code]) => { code.failures++; });
    }
    console.log(`配对码不对 ${clientIp(req)}`);
    return reply(res, 403), null;
  }

  return { ask, check, forget: user => codes.delete(user) };
}
