import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const FLAGS = 'Path=/; HttpOnly; Secure; SameSite=Strict';

export const sha256 = text => createHash('sha256').update(text).digest();

export function hashSecret(secret) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${scryptSync(secret, salt, 32).toString('base64')}`;
}

export function parseHash(text) {
  const [, salt, hash] = /^scrypt\$([\w+/=-]+)\$([\w+/=-]+)$/.exec(text) ?? [];
  const parsed = { salt: Buffer.from(salt ?? '', 'base64'), hash: Buffer.from(hash ?? '', 'base64') };
  return parsed.hash.length === 32 ? parsed : null;
}

// Resolves to null when the secret is right, else to the HTTP refusal. The attempt is counted before the slow
// hash and forgotten when it was right, so parallel guesses cannot slip past the limit.
export async function unlock(limiter, ip, secret, { salt, hash }) {
  const wait = limiter.wait(ip);
  if (wait) return { status: 429, headers: { 'Retry-After': Math.ceil(wait / 1000) } };
  const hit = limiter.add(ip);
  if (!timingSafeEqual(await scryptAsync(secret, salt, 32), hash)) return { status: 401 };
  limiter.forget(hit);
  return null;
}

// The secret of a login. No browser keeps a cookie for longer than 400 days.
export const cookieOf = ({ id, secret }) => `__Host-cb=${id}.${secret}; Max-Age=${400 * 24 * 3600}; ${FLAGS}`;
export const clearedCookie = `__Host-cb=; Max-Age=0; ${FLAGS}`;
export const readCookie = req => /(?:^|; ?)__Host-cb=(?<id>[\w-]{12})\.(?<secret>[\w-]{43})(?:;|$)/.exec(req.headers.cookie)?.groups;

// The token of a phone, for the app on it and for the app's call program.
export const readToken = req => /^Bearer +(?<id>[\w-]{8,32})\.(?<secret>[\w-]{43})$/i.exec(req.headers.authorization)?.groups;

// One from the time of the access code: when it expires, signed. Resolves to it as long as it is good.
export function oldCookie(key, req) {
  const [, cookie, expiry, mac] = /(?:^|; ?)__Host-cb=((\d{1,11})\.([\w-]{43}))(?:;|$)/.exec(req.headers.cookie) ?? [];
  if (!cookie || expiry < Date.now() / 1000) return null;
  return timingSafeEqual(Buffer.from(mac), Buffer.from(createHmac('sha256', key).update(expiry).digest('base64url'))) ? cookie : null;
}

// Caddy runs on this machine and appends the caller's address; from anywhere else the header is a claim.
export function clientIp({ socket, headers }) {
  const plain = ip => ip.replace(/^::ffff:(?=[\d.]+$)/i, '');
  const peer = plain(socket.remoteAddress ?? '');
  const forwarded = /^(127\.|::1$)/.test(peer) && headers['x-forwarded-for'];
  return forwarded ? plain(forwarded.split(',').at(-1).trim()) : peer;
}

// Who counts as one for the limits. With IPv6 anybody has more addresses than could ever be counted, but they all begin with the same 48 bits.
export function clientNet(req) {
  const ip = clientIp(req);
  if (!isIPv6(ip)) return ip;
  const [head, tail = []] = ip.split('::').map(part => part.split(':').filter(Boolean));
  const groups = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return groups.slice(0, 3).map(group => parseInt(group, 16).toString(16)).join(':');
}
