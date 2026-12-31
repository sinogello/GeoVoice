// Apple's end of the notifications: keeps what it gets, and answers as it is told to.
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import http2 from 'node:http2';
import { until } from './helpers.js';

const decode = part => JSON.parse(Buffer.from(part, 'base64url'));

export class Apple {
  got = []; // { token, headers, payload, size }
  sessions = [];
  answer = () => ({ status: 200 }); // or { status, reason }, or null for none

  static async start(t, port = 0) {
    const apple = new Apple();
    apple.keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    apple.server = http2.createServer();
    apple.server.on('session', session => apple.sessions.push(session));
    apple.server.on('stream', (stream, headers) => apple.#take(stream, headers));
    apple.server.listen(port, '127.0.0.1');
    await once(apple.server, 'listening');
    t.after(() => apple.stop());
    return apple;
  }

  // What the server has to be started with.
  get env() {
    const der = this.keys.privateKey.export({ format: 'der', type: 'pkcs8' });
    return { BARK_KEY: der.toString('base64'), BARK_HOST: `http://127.0.0.1:${this.server.address().port}` };
  }

  async #take(stream, headers) {
    const body = Buffer.concat(await stream.toArray());
    const push = { token: /^\/3\/device\/(.*)$/.exec(headers[':path'])[1], headers, payload: JSON.parse(body), size: body.length };
    this.got.push(push);
    const answer = this.answer(push);
    if (!answer) return;
    stream.respond({ ':status': answer.status });
    stream.end(answer.reason && JSON.stringify({ reason: answer.reason }));
  }

  next() {
    return until(() => this.got.shift(), 'a notification');
  }

  // The claims in the authorisation of a push, if the key has signed them.
  claims({ headers: { authorization } }) {
    const [, head, body, signature] = /^bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization);
    assert.ok(verify('sha256', Buffer.from(`${head}.${body}`), { key: this.keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.deepEqual(decode(head), { alg: 'ES256', kid: 'LH4T9V5U4R' });
    return decode(body);
  }

  cut() {
    for (const session of this.sessions.splice(0)) session.destroy();
  }

  stop() {
    this.cut();
    this.server.close();
  }
}
