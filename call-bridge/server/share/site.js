// A connection for one site: what comes from one end goes to the other. An end is as in end.js; how the bytes get to the phone is not known here.

// Takes the next piece only when the last one has left this program: whoever does not read stops the one who sends, and nobody else.
// Resolves to true when all that has come from the one end has been passed on, and to false if the other takes no more.
async function pass(from, to, pace, count) {
  for await (const data of from) {
    for (let rest = data; rest.length;) {
      const part = rest.subarray(0, pace.slice);
      await pace.turn(part.length);
      if (!await to.write(part)) return false;
      count(part.length);
      rest = rest.subarray(part.length);
    }
  }
  return true;
}

// Resolves when it is over and both ends are closed. `count` is told how many bytes have gone `up` to the site or `down` from it.
export async function join(client, phone, pace, count) {
  const ways = [
    pass(client.from, phone, pace, bytes => count('up', bytes)),
    pass(phone.from, client, pace, bytes => count('down', bytes)),
  ];
  try {
    // If one end is gone, what had come from it before still goes to the other.
    if (!await Promise.race(ways)) await Promise.all(ways);
  } finally {
    client.close();
    phone.close();
  }
}
