// The call programs on the phones: whose each of them is. They come with the token of their phone. All that is not about that one is for those
// from before 3.0, see "A call program before 3.0" in PROTOCOL.md.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { clientIp, clientNet, readToken, sha256, unlock } from './auth.js';
import { reply, replyJson } from './http.js';
import { Limiter } from './limiter.js';
import { ADMIN } from './logins.js';

const ID = /^[\w-]{8,64}$/;
const OWN = 'own.'; // how such a token begins

export function createCallers(config, { access, transaction }, { accounts, codes }) {
  const attempts = new Limiter({ max: 30, ms: 10 * 60_000, perKey: true }); // caps what strangers can make us hash

  // Resolves to { user, id, own }: whose it is, and on which phone. Or to { status, headers }, the refusal.
  async function who(req) {
    const phone = readToken(req);
    if (phone) {
      const { user, secret } = access.device.get(phone.id) ?? {};
      return secret && timingSafeEqual(sha256(phone.secret), secret) ? { user, id: phone.id, own: true } : { status: 401 };
    }
    const [, token] = /^Bearer +(\S+)$/i.exec(req.headers.authorization) ?? [];
    const { 'x-phone-id': named = '' } = req.headers;
    const id = ID.test(named) ? named : 'phone'; // 1.0 does not say which phone it is
    const known = access.caller.get(id), own = token?.startsWith(OWN) ?? false;
    if (!token || own !== !!known) return { status: 401 };
    if (own) return known.secret && timingSafeEqual(sha256(token.slice(OWN.length)), known.secret) ? { user: known.user, id, own } : { status: 401 };
    const refusal = await unlock(attempts, clientNet(req), token, config.phoneTokenHash);
    if (refusal?.status === 401) console.log(`手机密钥不对 ${clientIp(req)}`);
    return refusal ?? { user: ADMIN, id, own };
  }

  const list = user => access.callers.all(user).map(caller => ({ ...caller }));
  const tell = user => accounts.get(user).tellPages({ type: 'callers', callers: list(user) });

  // From here on nobody else gets in with this id.
  async function pair(req, res) {
    const found = await codes.check(req, res, ID);
    if (!found) return;
    const { user, phoneId, model } = found, secret = randomBytes(32).toString('base64url');
    const known = access.caller.get(phoneId), before = known?.user ?? ADMIN; // one that had none of its own has come with the token of the admin's
    if (known?.user !== user && access.callerCount.get(user).n >= config.limits.phones) return reply(res, 507);
    transaction(() => access.pairCaller.run(phoneId, user, sha256(secret), typeof model === 'string' ? model.slice(0, 100) : '', Date.now()));
    replyJson(res, { token: `${OWN}${secret}` });
    console.log(`拨号程序已配对，用户 ${user}`);
    tell(user);
    if (before === user) return;
    accounts.get(before).bridge.drop(phoneId);
    if (known) tell(before);
  }

  function remove(user, id) {
    if (!transaction(() => access.forgetCaller.run(id, user)).changes) return;
    accounts.get(user).bridge.drop(id);
    tell(user);
  }

  return {
    who, pair,
    hello: user => ({ callers: list(user) }),
    fromPage: user => ({ 'caller.remove': [m => typeof m.id === 'string', (page, { id }) => remove(user, id)] }),
  };
}
