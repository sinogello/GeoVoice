import { STATUS_CODES } from 'node:http';

let security = {};
export const secure = headers => { security = headers; };
export const TEXT = { 'Content-Type': 'text/plain; charset=utf-8' };
const JSON_TYPE = { 'Content-Type': 'application/json; charset=utf-8' };

export function reply(res, status, headers, body) {
  res.statusCode = status;
  res.setHeaders(new Map(Object.entries({ ...security, 'Cache-Control': 'no-store', ...headers })));
  res.end(body);
}

export const replyJson = (res, body, status = 200) => reply(res, status, JSON_TYPE, JSON.stringify(body));

// The same for a bare socket: a refused upgrade, or a request that could not be parsed.
export function refuse(socket, status, headers) {
  const lines = Object.entries({ ...security, ...headers, 'Content-Length': 0, Connection: 'close' });
  const head = [`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, ...lines.map(line => line.join(': '))];
  socket.end(`${head.join('\r\n')}\r\n\r\n`, () => socket.destroy());
}

// Resolves to the object in the body. If it is no use the request has been answered, and it resolves to null.
export async function readJson(req, res, limit) {
  let body, size = 0;
  const chunks = [];
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        reply(res, 413, { Connection: 'close' });
        return null;
      }
      chunks.push(chunk);
    }
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch { /* cut off, or no JSON; the error would quote it */ }
  if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  if (!res.closed) reply(res, 400);
  return null;
}

// An error is logged by its kind and place only: its message may quote what was in the request.
export const logError = error => console.error(`出错 ${error.errstr ?? error.code ?? error.name} ${error.stack?.match(/ at (.*file:.*)/)?.[1] ?? ''}`);

// For timers: an error in one that nobody catches ends the process, and with it a call.
export function guard(action) {
  try {
    action();
  } catch (error) {
    logError(error);
  }
}
