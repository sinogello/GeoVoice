// A client that goes online through the relay, as Surge and Clash do it: Trojan in a WebSocket.
// `at` is where: { path } is the Unix socket of the relay itself, { host, port, tls } is Caddy in front of it; `tls` is true, or the options for it.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { WebSocket } from 'ws';

export const trojanSecret = secret => createHash('sha224').update(secret).digest('hex');
export const clientHash = secret => createHash('sha256').update(trojanSecret(secret)).digest('hex'); // as it is in the list

function addressOf(host) {
  if (isIP(host) === 4) return [1, ...host.split('.')];
  if (!isIP(host)) return [3, host.length, ...Buffer.from(host)];
  const [head, tail = []] = host.split('::').map(part => part.split(':').filter(Boolean));
  const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return [4, ...Buffer.from(groups.map(group => group.padStart(4, '0')).join(''), 'hex')];
}

export function trojanHead(secret, host, port, command = 1) {
  return Buffer.concat([
    Buffer.from(`${trojanSecret(secret)}\r\n`),
    Buffer.from([command, ...addressOf(host), port >> 8, port & 255]),
    Buffer.from('\r\n'),
  ]);
}

// One of UDP, as it comes after such a head with command 3, and as the answers come.
export function datagram(host, port, data) {
  return Buffer.concat([Buffer.from([...addressOf(host), port >> 8, port & 255, data.length >> 8, data.length & 255]), Buffer.from('\r\n'), Buffer.from(data)]);
}

export class FakeClient {
  received = 0; // bytes
  code = null; // with which it has been closed
  status = null; // of HTTP, if it has been refused
  #data = [];

  // `data` goes out together with the head. `head` null: nothing goes out by itself. `isKept` false: only counts what comes.
  constructor(at, { secret = 'secret', host = 'example.com', port = 443, data = '', head = trojanHead(secret, host, port), isKept = true, path = '/share', headers } = {}) {
    const tls = at.tls === true ? {} : at.tls;
    const url = at.path ? `ws+unix://${at.path}:${path}` : `${tls ? 'wss' : 'ws'}://${at.host}:${at.port}${path}`;
    this.ws = new WebSocket(url, { headers, perMessageDeflate: false, ...tls });
    this.opened = new Promise(resolve => this.ws.on('open', resolve));
    if (head) this.opened.then(() => this.ws.send(Buffer.concat([head, Buffer.from(data)])));
    this.ws.on('message', bytes => {
      this.received += bytes.length;
      if (isKept) this.#data.push(bytes);
    });
    this.ws.on('unexpected-response', (req, res) => {
      this.status = res.statusCode;
      req.destroy();
      this.ws.emit('close', null);
    });
    this.ws.on('error', () => {});
    this.closed = new Promise(resolve => this.ws.once('close', code => {
      this.code = code;
      resolve(this);
    }));
  }

  get data() {
    return Buffer.concat(this.#data);
  }

  get text() {
    return this.data.toString();
  }

  // Resolves when it has left this program.
  async send(data) {
    await this.opened;
    return new Promise(resolve => this.ws.send(data, resolve));
  }

  close() {
    this.ws.close(1000);
  }

  // Without a word.
  cut() {
    this.ws.terminate();
  }
}
