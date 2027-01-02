// The line to the main program: JSON, one message on each line. The main program connects to this one.
import { createServer } from 'node:net';
import { logError } from '../http.js';

const FULL = 1024 * 1024; // what it does not read waits in memory

export function createControl({ joined, handle }) {
  let main = null;

  const server = createServer(socket => {
    main?.destroy(); // the one that has come last is right
    main = socket;
    let rest = '';
    socket.setEncoding('utf8').on('data', text => {
      rest += text;
      if (!text.includes('\n')) return;
      const messages = rest.split('\n');
      rest = messages.pop();
      for (const message of messages) {
        try {
          handle(JSON.parse(message));
        } catch (error) {
          logError(error);
        }
      }
    });
    socket.on('error', () => {}); // `close` follows
    socket.on('close', () => {
      if (main === socket) main = null;
    });
    joined();
  });

  return {
    server,
    isJoined: () => main !== null,
    send(type, body) {
      main?.write(`${JSON.stringify({ type, ...body })}\n`);
      if (main?.writableLength > FULL) main.destroy();
    },
    close() {
      main?.destroy();
      server.close();
    },
  };
}
