import { createHmac } from 'node:crypto';

// coturn REST credentials. `side` is c for the page and p for the phone.
export function iceServers({ turnHost, turnSecret }, callId, side) {
  const username = `${Math.floor(Date.now() / 1000) + 3 * 3600}:${callId}-${side}`;
  const credential = createHmac('sha1', turnSecret).update(username).digest('base64');
  return [
    { urls: [`turn:${turnHost}:80?transport=tcp`, `turn:${turnHost}:3478?transport=udp`], username, credential },
    { urls: [`stun:${turnHost}:3478`] },
  ];
}
