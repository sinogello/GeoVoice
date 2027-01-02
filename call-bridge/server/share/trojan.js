// The first bytes of a client: its secret, which it has hashed itself, and where it wants to go.
const TCP = 1, UDP = 3; // the commands
const SIZES = { 1: 4, 4: 16 }; // of an address, by its kind; a name has its length in front
const TEXTS = {
  1: address => address.join('.'),
  3: name => name.toString('latin1'),
  4: address => address.toString('hex').match(/..../g).join(':'),
};

// null: there is more to come. false: it is nonsense. Else `rest` is what follows. With `udp` it is not for `host`: each datagram says where it goes.
export function readHead(data) {
  if (data.length < 60) return null;
  const [command, kind, length] = data.subarray(58, 61);
  if (!/^[0-9a-f]{56}\r\n$/.test(data.toString('latin1', 0, 58)) || ![TCP, UDP].includes(command)) return false;
  const start = kind === 3 ? 61 : 60;
  const size = kind === 3 ? length : SIZES[kind];
  if (kind === 3 && length === undefined) return null;
  if (!size) return false;

  const end = start + size;
  if (data.length < end + 4) return null;
  const host = TEXTS[kind](data.subarray(start, end));
  const port = data.readUInt16BE(end), udp = command === UDP;
  if (!/^[!-~]+$/.test(host) || (!port && !udp) || data.toString('latin1', end + 2, end + 4) !== '\r\n') return false;
  return { secret: data.toString('latin1', 0, 56), host, port, udp, rest: data.subarray(end + 4) };
}
