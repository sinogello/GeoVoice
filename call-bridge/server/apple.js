// The connection to Apple, one for all users, see "Bark" in PROTOCOL.md.
import { sign } from 'node:crypto';
import http2 from 'node:http2';

const KEY_ID = 'LH4T9V5U4R', TEAM_ID = '5U8LBRXG3A', TOPIC = 'me.fin.bark'; // published by the author of Bark, as the key is
const MINUTE = 60_000;

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function createApple(config) {
  let session = null;
  let pass = null; // { text, madeAt }

  // Good for an hour, and Apple does not like a new one more often than every 20 minutes.
  function authorization() {
    if (!pass || Math.abs(Date.now() - pass.madeAt) > 40 * MINUTE) {
      const text = `${encode({ alg: 'ES256', kid: KEY_ID })}.${encode({ iss: TEAM_ID, iat: Math.floor(Date.now() / 1000) })}`;
      const signature = sign('sha256', Buffer.from(text), { key: config.barkKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      pass = { text: `bearer ${text}.${signature}`, madeAt: Date.now() };
    }
    return pass.text;
  }

  // One that nobody has used for a while can be dead without a sign of it.
  function connect() {
    if (session && !session.closed && !session.destroyed) return session;
    session = http2.connect(config.barkHost, { autoSelectFamilyAttemptTimeout: 1000 });
    session.on('error', () => {}); // what is on its way hears of it too
    session.setTimeout(MINUTE, session.close);
    session.unref();
    return session;
  }

  // Resolves to { status, why }. The status is 0 without an answer.
  const post = (token, headers, body) => new Promise(resolve => {
    const link = connect();
    const late = setTimeout(() => link.destroy(), config.timers.barkTry);
    let status = 0, why = '没有回答', text = '';
    const req = link.request({ ':method': 'POST', ':path': `/3/device/${token}`, authorization: authorization(), 'apns-topic': TOPIC, ...headers });
    req.setEncoding('utf8');
    req.on('response', answer => { status = answer[':status']; });
    req.on('data', chunk => { text += chunk; });
    req.on('error', error => { why = error.cause?.code ?? error.code; });
    req.on('close', () => {
      clearTimeout(late);
      resolve({ status, why: status ? /"reason":"(\w{1,40})"/.exec(text)?.[1] ?? `${status}` : why });
    });
    req.end(body);
  });

  return { post, refused: () => { pass = null; } };
}
