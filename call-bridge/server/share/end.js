// The two ends of a connection, the WebSocket of a client and the bare socket of the phone, made to look the same.
import { Readable } from 'node:stream';

const DROPPED = 64 * 1024; // bytes: more than a site says to somebody who has just told it something

// `socket` is the one under the WebSocket, or `peer` itself. `first` is what has come from it already. `patience`: in ms, how long it may take to
// close. The WebSocket sees to that itself.
export function endOf(peer, socket, first, patience) {
  const isWeb = peer !== socket;
  const event = isWeb ? 'message' : 'data';
  // What has come from this end waits here. In the socket it would be lost as soon as that closes, or cannot write any more.
  const from = new Readable({ read: () => peer.resume() });
  const over = () => from.push(null);
  const take = data => from.push(data) || peer.pause();
  take(first);
  peer.on(event, take);
  for (const end of ['end', 'close']) socket.on(end, over); // Caddy may pass on only the first

  return {
    from,

    // Resolves to whether it has been taken. An end that takes nothing any more has nothing more to say either.
    write: data => new Promise(resolve => {
      const done = error => {
        if (error) over();
        resolve(!error);
      };
      if (isWeb) peer.send(data, done);
      else peer.write(data, done);
    }),

    // What it has taken still arrives. Until then the door has to stay open, and what comes is dropped: if Caddy cannot get rid of something in one
    // direction, it throws away what is on its way in the other.
    close() {
      over();
      peer.off(event, take);
      peer.resume();
      if (socket.writableLength) return socket.destroy(); // it stands still, and may do so for ever
      if (isWeb) return peer.close(1000);
      let dropped = 0;
      peer.on('data', data => (dropped += data.length) > DROPPED && peer.destroy());
      const timer = setTimeout(() => peer.destroy(), patience).unref(); // it may have died
      peer.on('close', () => clearTimeout(timer));
      peer.end();
    },

    destroy: () => socket.destroy(),
  };
}
