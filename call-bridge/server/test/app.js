// The app 通信中转 as the contract describes it, seen from the server.
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import { openPage, request } from './helpers.js';

export const CN = { sub: 2, slot: 0, carrier: 'CMCC', name: '卡 1', number: '+8613900000001', country: 'cn' };
export const HK = { sub: 5, slot: 1, carrier: 'HK Mobile', name: 'HK', number: '', country: 'hk' };
export const incoming = fields => ({ type: 'sms.received', id: randomUUID(), from: '95588', text: '验证码 123456', at: Date.now(), sentAt: Date.now() - 3000, sub: 2, slot: 0, ...fields });
export const status = (id, state, error) => ({ type: 'sms.status', id, state, error });

export class App {
  phone = { model: 'Fake 1', version: '2.0', canSend: true, lines: [CN], problems: [] };

  constructor(server, { phoneId = randomBytes(32).toString('hex'), ...phone } = {}) {
    this.server = server;
    this.phoneId = phoneId;
    Object.assign(this.phone, phone);
  }

  pair(code, headers) {
    const body = JSON.stringify({ code, phoneId: this.phoneId, phone: this.phone });
    return request(this.server, 'POST', '/device/pair', { headers, body }).then(res => {
      if (res.status === 200) this.token = JSON.parse(res.body).token;
      return res;
    });
  }

  // Resolves to the answer { status, headers, send, telegram }; `gone` cuts the connection.
  sync({ wait = 0, events = [], token = this.token, body, headers } = {}) {
    let req;
    const answer = new Promise((resolve, reject) => {
      const options = { host: '127.0.0.1', port: this.server.port, method: 'POST', path: '/device/sync', agent: false, headers: { Authorization: `Bearer ${token}`, ...headers } };
      req = http.request(options, async res => {
        const raw = Buffer.concat(await res.toArray()).toString();
        resolve({ status: res.statusCode, headers: res.headers, ...(res.statusCode === 200 && JSON.parse(raw)) });
      }).on('error', reject);
      req.end(body ?? JSON.stringify({ wait, phone: this.phone, events }));
    });
    return Object.assign(answer, { gone: () => { answer.catch(() => {}); req.destroy(); } });
  }
}

export async function pairApp(server, page, options) {
  const app = new App(server, options);
  const { code } = await page.ask('device.code');
  const res = await app.pair(code);
  if (res.status !== 200) throw new Error(`not paired: ${res.status}`);
  const { devices, paired } = await page.next('devices');
  app.device = devices.find(device => device.id === paired);
  app.line = app.device.lines[0]?.id;
  return app;
}

export async function openApp(server, options) {
  const page = await openPage(server);
  await page.next('hello');
  return { page, app: await pairApp(server, page, options) };
}

// Sends an SMS from the page and resolves to its id once the server has it.
export async function sendSms(page, app, fields) {
  const id = randomUUID();
  page.send('sms.send', { id, line: app.line, to: '13800138000', text: '你好', age: 0, ...fields });
  await page.sms(id);
  return id;
}
