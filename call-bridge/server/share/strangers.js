// Whoever opens /share is a stranger until the first bytes have said the secret of a client.
import { readHead } from './trojan.js';

const PIECE = 300; // so many bytes even the smallest piece takes in memory

export function createStrangers({ timers, limits }, admit) {
  const strangers = new Map(); // how much each of them has sent, the oldest first

  function drop(ws) {
    strangers.delete(ws);
    ws.terminate();
  }

  // Each of them may send a large message, but not all at once: a small server does not have that much memory.
  function weigh(ws, data) {
    if (!strangers.has(ws)) return; // its secret was in there
    strangers.set(ws, strangers.get(ws) + data.length + PIECE);
    const all = [...strangers.values()].reduce((sum, size) => sum + size, 0);
    if (all > limits.unknown) drop([...strangers].reduce((most, one) => (one[1] > most[1] ? one : most))[0]);
  }

  function add(ws, socket) {
    // The oldest goes, not the new one: a client says its secret at once, and else anybody could keep it out by being there first.
    if (strangers.size >= limits.strangers) drop(strangers.keys().next().value);
    strangers.set(ws, 0);
    const timer = setTimeout(() => drop(ws), timers.stranger).unref();
    const count = data => weigh(ws, data);
    const leave = () => {
      clearTimeout(timer);
      socket.off('data', count);
      strangers.delete(ws);
    };

    let data = Buffer.alloc(0);
    const listen = message => {
      data = Buffer.concat([data, message]);
      const head = readHead(data);
      if (head === null) return;
      ws.off('message', listen);
      leave();
      if (head) admit(ws, socket, head);
      else ws.terminate();
    };
    socket.on('data', count);
    ws.on('message', listen);
    ws.on('close', leave);
  }

  return {
    add,
    close: () => [...strangers.keys()].forEach(drop),
    count: () => strangers.size,
  };
}
