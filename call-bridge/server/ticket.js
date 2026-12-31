// node ticket.js            prints a ticket with which the admin can log in one more device, see "Logging in" in PROTOCOL.md
// node ticket.js --first    only if nobody can have been logged in yet
// deploy/ticket.sh runs it as the user of the server: a file of the database that belongs to root would lock the server out.
import path from 'node:path';
import { ADMIN, createTicket } from './logins.js';
import { openStore } from './store.js';

try {
  const store = openStore(path.join(process.env.STATE_DIRECTORY, 'sms.db')); // as in config.js
  const [{ seenAt, phones }] = store.access.users.all(0);
  const first = seenAt === null && !phones; // a phone can only have been added on a page that was logged in
  if (first || process.argv[2] !== '--first') {
    const ticket = createTicket(store, ADMIN, 3600_000);
    console.error(`${first ? '还没有人登录过。' : ''}下面的登录码 1 小时内有效，只能用一次：`);
    console.log(ticket);
  }
} catch (error) {
  console.error(`没有生成登录码：${error.message}`);
  process.exit(1);
}
