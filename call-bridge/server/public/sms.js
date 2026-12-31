// SMS data: what the server has, what is still on its way there, and drafts. No DOM. Uses the socket of the call part and never touches it.

export const data = {
  devices: [], unread: 0, seen: 0, ready: false, threads: new Map(), threadsFrom: 0, moreThreads: false, loaded: false, open: null, messages: new Map(), messagesFrom: 0, older: false,
  outbox: read('sms.outbox', []),
};

let host = {};    // send(message) -> boolean, inCall(), changed(), refiled(entry, message), refused(entry, reason) -> taken back
let timer = 0;
const told = new Map();   // what the server has been told to be seen: thread -> seq, undefined for the list

export function start(on) { host = on; }

// ---- on this device

function read(key, or) {
  try { return JSON.parse(localStorage.getItem(key)) ?? or; } catch { return or; }
}

function write(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

/** What stands in the fields of a thread, or of a new SMS (''). { text, to, line } */
export const draft = key => read('sms.drafts', {})[key] ?? {};
export function setDraft(key, { text, to, line }) {
  const { [key]: _, ...others } = read('sms.drafts', {});
  write('sms.drafts', text || to ? { ...others, [key]: { text, to, line } } : others);
}
export const lastLine = () => read('sms.line', null);

// Always from what is stored: another tab may have changed it. Without storage it lives as long as the page.
let stores = true;
function setOutbox(edit) {
  data.outbox = edit(stores ? read('sms.outbox', []) : data.outbox);
  stores = write('sms.outbox', data.outbox);
}

// ---- lists. `seq` is the order. Both lists have no gap between their newest entry and `...From`.

function putThread(thread) {
  if (thread.last && !(data.moreThreads && thread.last.seq < data.threadsFrom)) data.threads.set(thread.key, thread);
  else data.threads.delete(thread.key);
}

function putMessage(message) {
  if (message.thread !== data.open || (data.older && message.seq < data.messagesFrom)) return;
  data.messages.set(message.id, message);
}

function takeThreads({ before, threads, more }) {
  if (before == null) data.threads = new Map();
  else if (before !== data.threadsFrom) return;   // asked for before the list was loaded again
  for (const thread of threads) data.threads.set(thread.key, thread);
  Object.assign(data, { threadsFrom: threads.at(-1)?.last.seq ?? 0, moreThreads: more, loaded: true });
}

function takeMessages({ thread, before, messages, more }) {
  if (thread !== data.open) return;
  const lowest = messages.at(-1)?.seq ?? 0;
  if (before != null && before !== data.messagesFrom) return;
  // The newest page counts for all it covers. If it does not touch what is here, there is a gap, and what is here goes.
  // So it does if the page is all there is, or if nothing has been loaded yet and a new SMS was faster than this answer.
  const touches = before == null && more && data.messagesFrom > 0 && messages.some(({ id }) => data.messages.has(id));
  if (before == null) for (const { id, seq } of [...data.messages.values()]) if (!touches || seq >= lowest) data.messages.delete(id);
  for (const message of messages) {
    data.messages.set(message.id, message);
    settle(message.id);   // the server has it, only its answer was lost
  }
  if (!touches) Object.assign(data, { messagesFrom: lowest, older: more });
}

const ask = (type, from) => host.send({ type, ...from });
export const askThreads = () => ask('sms.threads', { before: data.threadsFrom });
export const askOlder = () => ask('sms.messages', { thread: data.open, before: data.messagesFrom });

/** null: no thread is on screen. */
export function openThread(key) {
  if (key === data.open) return;
  Object.assign(data, { open: key, messages: new Map(), messagesFrom: 0, older: false });
  if (key !== null) ask('sms.messages', { thread: key });
}

/** The owner has the end of this thread before their eyes, or the list if none is named. */
export function seen(key) {
  const last = Math.max(0, ...[...data.threads.values()].filter(thread => key === undefined || thread.key === key).map(thread => thread.lastIn));
  if (last > Math.max(data.seen, told.get(key) ?? 0) && host.send({ type: 'sms.seen', seq: last, thread: key })) told.set(key, last);
}

export const erase = what => host.send({ type: 'sms.delete', ...what });

// ---- messages of the server

export function receive(m) {
  if (m.type === 'hello') {
    Object.assign(data, { devices: m.devices ?? [], unread: m.unread ?? 0, seen: m.seen ?? 0, ready: true });
    told.clear();
    clearTimeout(timer);
    timer = setTimeout(refresh, host.inCall() ? 1000 : 0);   // the call is being taken up again, and comes first
  } else if (m.type === 'devices') data.devices = m.devices;
  else if (m.type === 'sms.threads') takeThreads(m);
  else if (m.type === 'sms.messages') takeMessages(m);
  else if (m.type === 'sms.rejected') rejected(m);
  else if (m.type === 'sms') news(m);
  else return;
  host.changed();
}

function refresh() {
  ask('sms.threads');
  if (data.open !== null) ask('sms.messages', { thread: data.open });
  setOutbox(entries => entries);
  data.outbox.filter(entry => entry.state === 'waiting').forEach(post);
}

function news({ unread, seen: upTo, thread, messages = [], deleted }) {
  Object.assign(data, { unread, seen: upTo });
  if (deleted?.id) {
    data.messages.delete(deleted.id);
    settle(deleted.id);
  } else if (deleted && deleted.thread === data.open) {
    for (const { id, seq, state } of [...data.messages.values()]) if (seq <= deleted.upTo && !['queued', 'accepted'].includes(state)) data.messages.delete(id);
    data.older = false;
  }
  if (thread) putThread(thread);
  for (const message of messages) {
    putMessage(message);
    const entry = settle(message.id);
    if (!entry || entry.thread === message.thread) continue;
    // It was to somebody new, or the server files the number under another form of it. What else waits for that number moves along.
    setOutbox(entries => entries.map(o => (o.thread === entry.thread && o.to === entry.to ? { ...o, thread: message.thread } : o)));
    host.refiled(entry, message);
  }
}

// ---- sending: written down first, then sent with the same id after every hello until the server has said something about that id

function settle(id) {
  const entry = data.outbox.find(o => o.id === id);
  if (entry) setOutbox(entries => entries.filter(o => o.id !== id));
  return entry;
}

function post({ id, line, to, text, at, instead }) {
  if (instead) erase({ id: instead });   // first: once the server has the new one, the old one is certainly gone
  host.send({ type: 'sms.send', id, line, to, text, age: Math.max(0, Date.now() - at) });
}

/** `thread`: '' for a new SMS, else `to` is its key. `instead`: the id of one that did not go out and that this one replaces. */
export function send({ thread, to, line, text, instead }) {
  const entry = { id: crypto.randomUUID(), thread, to, line, text, instead, at: Date.now(), state: 'waiting' };
  setOutbox(entries => [...entries, entry]);
  write('sms.line', line);
  post(entry);
  host.changed();
}

export function forget(id) {
  settle(id);
  host.changed();
}

function rejected({ id, reason }) {
  const entry = data.outbox.find(o => o.id === id);
  if (!entry) return;
  if (host.refused(entry, reason)) settle(id);
  else setOutbox(entries => entries.map(o => (o.id === id ? { ...o, state: 'refused', error: reason } : o)));
}
