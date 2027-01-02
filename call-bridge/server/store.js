// Everything that is on disk: the users and their logins, the phones with the app, their lines (one per SIM), what goes online through them,
// the SMS, the calls and the settings. The only file with SQL in it.
import { statfsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// One step per version, and none is changed once it has been deployed. A step only adds, or puts texts right: whoever goes back to an
// older release goes on with the same database. A new column needs a default, because an older release does not fill it in.
const STEPS = [`
  CREATE TABLE device (
    id        TEXT PRIMARY KEY,         -- random, the first half of the token
    phone_id  TEXT NOT NULL UNIQUE,     -- a phone that is paired again keeps its row
    secret    BLOB,                     -- SHA-256 of the second half; NULL: removed by the owner, kept to explain old messages
    model     TEXT NOT NULL,
    version   TEXT NOT NULL,
    can_send  INTEGER NOT NULL,
    problems  TEXT NOT NULL,            -- JSON, a list of words
    seen_at   INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE line (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL REFERENCES device,
    sub       INTEGER NOT NULL,         -- Android's subscription id
    slot      INTEGER NOT NULL,
    carrier   TEXT NOT NULL,
    name      TEXT NOT NULL,
    number    TEXT NOT NULL,            -- '': the phone cannot read it
    country   TEXT NOT NULL,            -- of the SIM: cn, hk; '': unknown
    active    INTEGER NOT NULL,         -- 0: not in the phone at the moment
    UNIQUE (device_id, sub)
  ) STRICT;

  CREATE TABLE message (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT, -- the order of arrival, and the order on the page
    id        TEXT NOT NULL UNIQUE,     -- made by the phone (in) or by the page (out)
    device_id TEXT NOT NULL REFERENCES device,
    line_id   INTEGER REFERENCES line,  -- NULL: the phone did not say which SIM
    dir       TEXT NOT NULL CHECK (dir IN ('in', 'out')),
    thread    TEXT NOT NULL,            -- threadKey()
    address   TEXT NOT NULL,            -- in: as the network gave it; out: where it goes
    text      TEXT NOT NULL,
    at        INTEGER NOT NULL,         -- in: when the phone got it; out: when it came here
    sent_at   INTEGER,                  -- only for dir 'in': what the network says; NULL: nothing usable
    stored_at INTEGER NOT NULL,         -- when it came here, by the clock of this server
    parts     INTEGER NOT NULL,         -- what it costs at most, for the limits
    state     TEXT,                     -- only for dir 'out', see RANK
    handed_at INTEGER,                  -- when it was first in an answer to the phone
    error     TEXT NOT NULL DEFAULT '',
    deleted   INTEGER NOT NULL DEFAULT 0, -- 1: the contents are gone, the id stays, or a repeated upload would bring it back
    CHECK ((dir = 'out') = (state IS NOT NULL))
  ) STRICT;

  CREATE INDEX message_thread ON message (thread, seq) WHERE deleted = 0;
  CREATE INDEX message_in ON message (seq) WHERE dir = 'in' AND deleted = 0;
  CREATE INDEX message_open ON message (device_id, seq) WHERE state IN ('queued', 'accepted');
  CREATE INDEX message_out ON message (stored_at) WHERE dir = 'out';

  CREATE TABLE owner (seen INTEGER NOT NULL) STRICT; -- one row; received SMS with a higher seq are unread
  INSERT INTO owner VALUES (0);
`, `
  ALTER TABLE message ADD COLUMN read INTEGER NOT NULL DEFAULT 0; -- 1: received, and above owner.seen, but it has been on screen in its thread
`, `
  CREATE TABLE setting (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
`, `
  -- Later ones go through tidy() in sms.js.
  UPDATE message SET text = trim(replace(replace(text, char(13), ''), char(1), ''), char(32, 9, 10)) WHERE dir = 'in';
`, `
  CREATE TABLE call (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    id        TEXT NOT NULL UNIQUE,     -- callId
    dir       TEXT NOT NULL CHECK (dir IN ('in', 'out')),
    number    TEXT NOT NULL,            -- '': withheld
    model     TEXT NOT NULL,            -- the phone, and the SIM in it, as they were then
    own       TEXT NOT NULL,
    label     TEXT NOT NULL,
    slot      INTEGER NOT NULL,
    at        INTEGER NOT NULL,         -- when it was placed, or began to ring
    active_at INTEGER,                  -- NULL: it was never on
    ended_at  INTEGER NOT NULL,
    reason    TEXT NOT NULL,
    seen      INTEGER NOT NULL DEFAULT 0, -- 1: missed, and the owner knows
    deleted   INTEGER NOT NULL DEFAULT 0  -- 1: the contents are gone, the id stays, or a phone that tells it again would bring it back
  ) STRICT;
  CREATE INDEX call_at ON call (at) WHERE deleted = 0;

  ALTER TABLE device ADD COLUMN telegram INTEGER;      -- whether it forwards to Telegram, as the phone says. NULL: it cannot be switched
  ALTER TABLE device ADD COLUMN telegram_wish INTEGER; -- what the owner has chosen on the page, until the phone says the same
`, `
  CREATE TABLE user (
    id        INTEGER PRIMARY KEY AUTOINCREMENT, -- 1: the admin
    name      TEXT NOT NULL,
    made_at   INTEGER NOT NULL,
    seen      INTEGER NOT NULL DEFAULT 0, -- received SMS with a higher seq are unread; what the table owner was for
    ticket    BLOB UNIQUE,              -- SHA-256 of the ticket that gets one more device in; NULL: there is none
    ticket_until INTEGER,
    ticket_by    TEXT,                     -- the login on whose page it was made; NULL: made on the server itself
    ticket_login TEXT,                     -- the login that was made with it; NULL: nobody has used it yet
    ticket_nonce BLOB                      -- and SHA-256 of the nonce that came with it
  ) STRICT;
  INSERT INTO user (id, name, made_at, seen) SELECT 1, '管理员', unixepoch() * 1000, seen FROM owner;

  CREATE TABLE login (
    id        TEXT PRIMARY KEY,
    user      INTEGER NOT NULL REFERENCES user,
    secret    BLOB,                     -- SHA-256; NULL: ended. The row stays, or a cookie from before would make it again
    key       BLOB,                     -- the public key of the device, DER; NULL: it has not sent one yet
    touched   INTEGER,                  -- when somebody last tapped or typed on its page, 0: unknown. NULL: its key is in a chip and cannot get lost
    name      TEXT NOT NULL,
    made_at   INTEGER NOT NULL,
    seen_at   INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE caller ( -- the call daemons with a token of their own
    id        TEXT PRIMARY KEY,         -- X-Phone-Id
    user      INTEGER NOT NULL REFERENCES user,
    secret    BLOB,                     -- SHA-256; NULL: ended. The row stays, or the token that the phones of the admin share would do
    model     TEXT NOT NULL,
    made_at   INTEGER NOT NULL
  ) STRICT;

  ALTER TABLE device ADD COLUMN user INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE message ADD COLUMN user INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE call ADD COLUMN user INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX message_user ON message (user, thread, seq) WHERE deleted = 0;
  CREATE INDEX call_user ON call (user, at) WHERE deleted = 0;
`, `
  CREATE TABLE share_client ( -- what goes online through a phone
    id        INTEGER PRIMARY KEY AUTOINCREMENT, -- never used again: a phone knows by it whether somebody is new
    device_id TEXT NOT NULL REFERENCES device,
    name      TEXT NOT NULL,
    hash      TEXT NOT NULL,            -- SHA-256 of what it sends the relay, in hex. That is the SHA-224 of its secret, and would do in place of it
    made_at   INTEGER NOT NULL,
    used_at   INTEGER                   -- NULL: never
  ) STRICT;

  CREATE TABLE share_usage ( -- in bytes
    device_id TEXT NOT NULL REFERENCES device,
    client    INTEGER NOT NULL,         -- also one that has been removed: what it has used still counts
    day       TEXT NOT NULL,            -- 2027-01-31, by the clock of this server
    down      INTEGER NOT NULL,
    up        INTEGER NOT NULL,
    twice     INTEGER NOT NULL,         -- so many of these have gone over the SIM once more
    PRIMARY KEY (device_id, day, client)
  ) STRICT;

  ALTER TABLE device ADD COLUMN share_on INTEGER;      -- whether it shares its mobile data, as the phone says. NULL: its app cannot, or has not said
  ALTER TABLE device ADD COLUMN share_paused INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE device ADD COLUMN share_day INTEGER NOT NULL DEFAULT 2000000000; -- the limits, in bytes
  ALTER TABLE device ADD COLUMN share_month INTEGER NOT NULL DEFAULT 20000000000;
  ALTER TABLE device ADD COLUMN share_open INTEGER NOT NULL DEFAULT 0; -- the last number that has woken it,
  ALTER TABLE device ADD COLUMN share_key TEXT;        -- SHA-256 of the key that belongs to it, in hex,
  ALTER TABLE device ADD COLUMN share_seq INTEGER NOT NULL DEFAULT 0; -- and the last report of the relay that is in share_usage

  -- A phone that has been removed can come back, and the secrets of its clients must not. In here, because an older release removes phones as well.
  CREATE TRIGGER share_end AFTER UPDATE OF secret ON device WHEN new.secret IS NULL BEGIN
    DELETE FROM share_client WHERE device_id = new.id;
    DELETE FROM share_usage WHERE device_id = new.id;
    UPDATE device SET share_on = NULL, share_paused = 0, share_day = 2000000000, share_month = 20000000000, share_key = NULL WHERE id = new.id;
  END;
`];

// Runs at every start, because the owner can have gone back to an older release for a while. That one knows of no users, so everything it
// stores is the admin's, and one that is older still notes missed calls among the SMS, under the id of the call.
const CATCH_UP = `
  UPDATE user SET seen = max(seen, (SELECT seen FROM owner)) WHERE id = 1;
  UPDATE message SET user = (SELECT user FROM device WHERE id = device_id) WHERE user <> (SELECT user FROM device WHERE id = device_id);
  INSERT OR IGNORE INTO call (id, dir, number, model, own, label, slot, at, ended_at, reason, seen, user)
    SELECT m.id, 'in', CASE m.thread WHEN '未知号码' THEN '' ELSE m.thread END, device.model, coalesce(line.number, ''),
      coalesce(nullif(line.name, ''), line.carrier, ''), coalesce(line.slot, -1), m.at, m.at, 'missed', m.read = 1 OR m.seq <= user.seen, user.id
    FROM message m JOIN user ON user.id = m.user JOIN device ON device.id = m.device_id LEFT JOIN line ON line.id = m.line_id
    WHERE m.deleted = 0 AND m.dir = 'in' AND m.text = '[未接来电]' AND length(m.id) = 32 ORDER BY m.at;
  UPDATE message SET deleted = 1, thread = '', address = '', text = '' WHERE deleted = 0 AND id IN (SELECT id FROM call);
`;

// A state only gives way to one of a higher rank. A phone finds out about a failure once, so failed and sent are on the same step.
export const RANK = { __proto__: null, queued: 0, accepted: 1, unknown: 2, failed: 3, sent: 3, delivered: 4 };
const HOUR = 3600_000;
const BIG = 50e6; // bytes: more than 100,000 SMS. To write such a file anew takes about a second, and everybody has to wait for it

export function openStore(file) {
  const db = new DatabaseSync(file, { timeout: 1000 });
  // FULL: the phone deletes what it was told is stored, so it has to survive a power cut as well.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON');

  // `action` must not be async: it would be committed before it is done.
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK'); // with a full disk SQLite has already done it
      throw error;
    }
  }

  // For what is deleted. secure_delete does not leave it in the file, but the log in front of the file would keep it for a while.
  function wipe(action) {
    const result = transaction(action);
    untidy = true;
    emptyLog();
    return result;
  }

  // Brings what is in the log into the file. False: it has to stay in the log, because another program is reading.
  const emptyLog = () => !db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy;

  // SQLite moves what is in the file about to keep it in order, and does not wipe where it was. So a number could stay after its SMS has been deleted, and
  // even a text after a user has been removed. In a file that is written anew nothing is left over. Called now and then, see server.js.
  let untidy = true; // perhaps there was no time for it before the last end
  function tidy() {
    if (!untidy || !emptyLog()) return;
    const { bytes } = size.get(), { bavail, bsize } = statfsSync(file);
    if (bytes > BIG || bavail * bsize < 3 * bytes) return; // all of it goes through the log, and the SMS that come in need the room as well
    let done = false;
    db.exec('PRAGMA temp_store = MEMORY'); // VACUUM makes a copy of everything, and that is not for the disk
    try {
      db.exec('VACUUM');
      done = true;
    } finally {
      db.exec('PRAGMA temp_store = DEFAULT');
      if (emptyLog() && done) untidy = false;
    }
  }

  // All in one, because ticket.js can open the same new file at the same moment.
  transaction(() => {
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    STEPS.slice(version).forEach((step, n) => db.exec(`${step}; PRAGMA user_version = ${version + n + 1}`));
    db.exec(CATCH_UP);
  });

  const sql = text => db.prepare(text);
  const size = sql('SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size'); // in use
  // Who may come in. All the rest is asked for one user, see of().
  const access = {
    user: sql('SELECT name FROM user WHERE id = ?'),
    users: sql(`SELECT id, name, made_at AS madeAt, (SELECT max(seen_at) FROM login WHERE user = user.id) AS seenAt,
      (SELECT count(*) FROM login WHERE user = user.id AND secret IS NOT NULL) AS logins,
      (SELECT count(*) FROM device WHERE user = user.id AND secret IS NOT NULL) AS phones,
      CASE WHEN ticket_login IS NULL AND ticket_until > ? THEN ticket_until END AS ticketUntil FROM user ORDER BY id`),
    addUser: sql('INSERT INTO user (name, made_at) VALUES (?, ?) RETURNING id'),
    rename: sql('UPDATE user SET name = ? WHERE id = ?'),
    setTicket: sql('UPDATE user SET ticket = ?, ticket_until = ?, ticket_by = ?, ticket_login = NULL, ticket_nonce = NULL WHERE id = ?'),
    byTicket: sql('SELECT id AS user, ticket_until AS until, ticket_by AS by, ticket_login AS login, ticket_nonce AS nonce FROM user WHERE ticket = ?'),
    useTicket: sql('UPDATE user SET ticket_login = ?, ticket_nonce = ? WHERE id = ?'),
    noTicket: sql('UPDATE user SET ticket = NULL, ticket_until = NULL WHERE id = ?'),
    spoilTicket: sql('UPDATE user SET ticket = NULL, ticket_until = NULL WHERE ticket_login = ?'),
    spoilTicketsBy: sql('UPDATE user SET ticket = NULL, ticket_until = NULL WHERE ticket_by = ?'),

    login: sql('SELECT user, secret, key, touched FROM login WHERE id = ?'),
    logins: sql(`SELECT id, name, made_at AS madeAt, seen_at AS seenAt, CASE WHEN key IS NULL THEN NULL WHEN touched IS NULL THEN 'chip' ELSE 'page' END AS key
      FROM login WHERE user = ? AND secret IS NOT NULL ORDER BY made_at, rowid`),
    enter: sql('INSERT INTO login (id, user, secret, name, made_at, seen_at, touched) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    visit: sql("UPDATE login SET seen_at = ?, name = coalesce(nullif(?, ''), name) WHERE id = ? AND secret IS NOT NULL"),
    setKey: sql('UPDATE login SET key = ?, touched = CASE ? WHEN 1 THEN NULL ELSE touched END WHERE id = ?'),
    touch: sql('UPDATE login SET touched = ? WHERE id = ? AND touched IS NOT NULL'),
    end: sql('UPDATE login SET secret = NULL, key = NULL WHERE id = ? AND user = ? AND secret IS NOT NULL'),
    endAll: sql('UPDATE login SET secret = NULL, key = NULL WHERE user = ?'),
    forgetEnded: sql('DELETE FROM login WHERE user = ? AND secret IS NULL'),
    older: sql("SELECT (SELECT made_at FROM user WHERE id = 1) AS since, EXISTS (SELECT 1 FROM setting WHERE name = 'no old cookies') AS over"),
    endOlder: sql("INSERT INTO setting (name, value) VALUES ('no old cookies', '1') ON CONFLICT DO NOTHING"),

    device: sql('SELECT user, secret FROM device WHERE id = ?'),
    byPhone: sql('SELECT id, user FROM device WHERE phone_id = ?'),
    caller: sql('SELECT user, secret FROM caller WHERE id = ?'),
    callers: sql('SELECT id, model FROM caller WHERE user = ? AND secret IS NOT NULL ORDER BY made_at, rowid'),
    callerCount: sql('SELECT count(*) AS n FROM caller WHERE user = ?'),
    pairCaller: sql(`INSERT INTO caller (id, user, secret, model, made_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET user = excluded.user, secret = excluded.secret, model = excluded.model, made_at = excluded.made_at`),
    forgetCaller: sql('UPDATE caller SET secret = NULL WHERE id = ? AND user = ? AND secret IS NOT NULL'),
    pauseSharing: sql('UPDATE device SET share_paused = 1 WHERE user = ?'),

    // Each for one user: first its phones do not get in any more, with that all goes that belongs to sharing (see share_end), and in the end nothing of it is left.
    disarm: ['UPDATE device SET secret = NULL WHERE user = ?', 'DELETE FROM caller WHERE user = ?'].map(sql),
    // CAST: a number is bound as 2.0.
    remove: ['DELETE FROM message WHERE user = ?', 'DELETE FROM call WHERE user = ?', 'DELETE FROM line WHERE device_id IN (SELECT id FROM device WHERE user = ?)',
      'DELETE FROM device WHERE user = ?', 'DELETE FROM login WHERE user = ?', "DELETE FROM setting WHERE name LIKE CAST(? AS INTEGER) || '/%'", 'DELETE FROM user WHERE id = ?'].map(sql),
  };

  // `user` is a number from the table, never what somebody has sent, so it can stand in the text of the statements.
  function of(user) {
    const MESSAGE = `seq, id, dir, thread, address, text, device_id AS device, line_id AS line, at, sent_at AS sentAt, stored_at AS storedAt, state,
      handed_at AS handedAt, error, read`;
    const MINE = `user = ${user} AND deleted = 0`, LAST = `(SELECT coalesce(max(seq), 0) FROM message WHERE user = ${user})`;
    // About what a message takes up on the disk. The address is the thread as well, and that stands in two indexes.
    const SIZE = 'octet_length(text) + 4 * octet_length(address) + 300';
    // In a big file its place stays, and nothing else gets in there, so what it took up is noted in `parts`, which only counts for those from the page.
    // Never by taking the row out: SQLite would move the ones next to it, and what it leaves behind there is not wiped.
    const ERASE = `UPDATE message SET deleted = 1, parts = CASE dir WHEN 'in' THEN ${SIZE} ELSE parts END, thread = '', address = '', text = ''
      WHERE ${MINE} AND coalesce(state, '') NOT IN ('queued', 'accepted')`;
    const NAME = user === 1 ? '?' : `'${user}/' || ?`;
    const QUEUED = "state IN ('queued', 'accepted') AND state = 'queued'"; // the first half only says which index to use: message_open
    // Another line for the phone ?2, if it has less than ?1 of them. One that it has already does not need any room.
    const ROOM = '((SELECT count(*) FROM line WHERE device_id = ?2) < ?1 OR EXISTS (SELECT 1 FROM line WHERE device_id = ?2 AND sub = ?3))';
    // By the clock of this server. A day that is still to come, because the clock was wrong, does not count yet. total() because sum() can fail.
    const TODAY = "date('now', 'localtime')", MONTH = "date('now', 'localtime', 'start of month')";
    const USED = (whose, since) => `(SELECT total(down + up + twice) FROM share_usage WHERE ${whose} AND day BETWEEN ${since} AND ${TODAY})`;
    const PAIRED = `user = ${user} AND secret IS NOT NULL`;
    const q = {
      devices: sql(`SELECT id, secret IS NOT NULL AS paired, model, version, can_send AS canSend, problems, seen_at AS seenAt,
        telegram, telegram_wish AS wish FROM device WHERE user = ${user} ORDER BY rowid`),
      lines: sql(`SELECT id, device_id AS device, sub, slot, carrier, name, number, country, active FROM line
        WHERE device_id IN (SELECT id FROM device WHERE user = ${user}) ORDER BY device_id, slot, id`),
      secret: sql(`SELECT secret FROM device WHERE id = ? AND user = ${user}`),
      byPhone: sql(`SELECT id FROM device WHERE phone_id = ? AND user = ${user}`),
      pair: sql(`INSERT INTO device (id, phone_id, secret, model, version, can_send, problems, seen_at, user) VALUES (?, ?, ?, '', '', 0, '[]', ?, ${user})
        ON CONFLICT (phone_id) DO UPDATE SET secret = excluded.secret, seen_at = excluded.seen_at WHERE user = ${user}`),
      leave: sql(`UPDATE device SET phone_id = phone_id || ' ' || id WHERE id = ? AND user = ${user}`),
      forget: sql(`UPDATE device SET secret = NULL, can_send = 0, telegram_wish = NULL WHERE id = ? AND user = ${user}`),
      seen: sql('UPDATE device SET seen_at = ? WHERE id = ?'),
      info: sql(`UPDATE device SET model = ?1, version = ?2, can_send = ?3, problems = ?4, telegram = ?5,
        telegram_wish = CASE WHEN ?5 IS NULL OR ?5 = telegram_wish THEN NULL ELSE telegram_wish END WHERE id = ?6`),
      wish: sql(`SELECT telegram_wish AS telegram FROM device WHERE id = ? AND user = ${user}`),
      switchTelegram: sql(`UPDATE device SET telegram_wish = ? WHERE id = ? AND user = ${user} AND secret IS NOT NULL AND telegram IS NOT NULL`),
      unplug: sql('UPDATE line SET active = 0 WHERE device_id = ?'),
      plug: sql(`INSERT INTO line (device_id, sub, slot, carrier, name, number, country, active) SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1 WHERE ${ROOM}
        ON CONFLICT (device_id, sub) DO UPDATE SET slot = excluded.slot, carrier = excluded.carrier, name = excluded.name,
        number = excluded.number, country = excluded.country, active = 1`),
      meet: sql(`INSERT INTO line (device_id, sub, slot, carrier, name, number, country, active) SELECT ?2, ?3, ?4, '', '', '', '', 0 WHERE ${ROOM}
        ON CONFLICT DO NOTHING`),
      lineOf: sql('SELECT id, country FROM line WHERE device_id = ? AND sub = ?'),
      line: sql(`SELECT line.id, line.sub, line.country, device.id AS device, device.can_send AS canSend FROM line JOIN device ON device.id = line.device_id
        WHERE line.id = ? AND line.active = 1 AND device.secret IS NOT NULL AND device.user = ${user}`),
      receive: sql(`INSERT INTO message (id, device_id, line_id, dir, thread, address, text, at, sent_at, stored_at, parts, user)
        VALUES (?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, 0, ${user}) ON CONFLICT (id) DO NOTHING RETURNING ${MESSAGE}`),
      queue: sql(`INSERT INTO message (id, device_id, line_id, dir, thread, address, text, at, stored_at, parts, state, user)
        VALUES (?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, 'queued', ${user}) ON CONFLICT (id) DO NOTHING RETURNING ${MESSAGE}`),
      message: sql(`SELECT ${MESSAGE}, deleted FROM message WHERE id = ? AND user = ${user}`),
      settle: sql(`UPDATE message SET state = ?, error = ? WHERE seq = ? RETURNING ${MESSAGE}, deleted`),
      open: sql(`SELECT seq, handed_at AS handedAt FROM message WHERE device_id = ? AND state IN ('queued', 'accepted') ORDER BY seq`),
      late: sql(`UPDATE message SET state = 'failed', error = 'phone_offline'
        WHERE user = ${user} AND ${QUEUED} AND handed_at IS NULL AND abs(? - stored_at) >= ? RETURNING ${MESSAGE}, deleted`),
      pending: sql(`SELECT m.seq, m.id, line.sub, m.address AS "to", m.text, m.stored_at AS storedAt, m.handed_at AS handedAt
        FROM message m JOIN line ON line.id = m.line_id WHERE m.device_id = ? AND ${QUEUED} ORDER BY m.seq`),
      hand: sql(`UPDATE message SET handed_at = ? WHERE seq = ? RETURNING ${MESSAGE}, deleted`),
      parts: sql(`SELECT coalesce(sum(parts), 0) AS n FROM message WHERE user = ${user} AND dir = 'out' AND stored_at > ? AND error <> 'phone_offline'`),
      look: sql(`UPDATE user SET seen = min(?, ${LAST}) WHERE id = ${user} AND seen < min(?, ${LAST})`),
      read: sql(`UPDATE message SET read = 1 WHERE ${MINE} AND thread = ? AND seq <= ? AND seq > (SELECT seen FROM user WHERE id = ${user}) AND dir = 'in' AND read = 0`),
      count: sql(`SELECT seen, (SELECT count(*) FROM message WHERE ${MINE} AND dir = 'in' AND seq > seen AND read = 0) AS unread FROM user WHERE id = ${user}`),
      erase: sql(`${ERASE} AND thread = ? AND seq <= ?`),
      eraseOne: sql(`${ERASE} AND id = ?`),
      kept: sql(`SELECT ${MESSAGE} FROM message WHERE ${MINE} AND thread = ? AND seq <= ? ORDER BY seq`),
      threads: sql(`SELECT thread AS "key", max(seq) AS seq FROM message WHERE ${MINE} GROUP BY thread HAVING max(seq) < ? ORDER BY seq DESC LIMIT ?`),
      last: sql(`SELECT ${MESSAGE} FROM message WHERE ${MINE} AND thread = ? ORDER BY seq DESC LIMIT 1`),
      lastIn: sql(`SELECT coalesce(max(seq), 0) AS seq FROM message WHERE ${MINE} AND thread = ? AND dir = 'in'`),
      page: sql(`SELECT ${MESSAGE} FROM message WHERE ${MINE} AND thread = ? AND seq < ? ORDER BY seq DESC LIMIT ?`),
      whose: sql(`SELECT line.number, line.name, line.carrier, line.slot, device.model FROM line JOIN device ON device.id = line.device_id
        WHERE line.id = ?`),
      stored: sql(`SELECT coalesce(sum(CASE deleted WHEN 1 THEN max(parts, 300) ELSE ${SIZE} END), 0) AS n FROM message WHERE user = ${user}`),
      size: sql(`SELECT ${SIZE} AS n FROM message WHERE seq = ?`),

      calls: sql(`SELECT seq, dir, number, model, own, label, slot, at, active_at AS activeAt, ended_at AS endedAt, reason FROM call
        WHERE ${MINE} ORDER BY at DESC, seq DESC LIMIT ?`),
      call: sql(`SELECT seq, active_at AS activeAt, reason, deleted FROM call WHERE id = ? AND user = ${user}`),
      attempt: sql(`SELECT seq, reason FROM call WHERE ${MINE} AND dir = 'in' AND active_at IS NULL AND number = ? AND model = ? AND slot = ? AND ended_at > ?
        ORDER BY seq DESC LIMIT 1`),
      // The id can be that of a call of another user: a phone that has changed hands tells once more what it was not told is stored.
      addCall: sql(`INSERT INTO call (id, dir, number, model, own, label, slot, at, active_at, ended_at, reason, user)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${user}) ON CONFLICT (id) DO NOTHING`),
      endCall: sql('UPDATE OR IGNORE call SET id = ?, number = ?, active_at = ?, ended_at = ?, reason = ? WHERE seq = ?'),
      missed: sql(`SELECT count(*) AS n FROM call WHERE ${MINE} AND reason = 'missed' AND seen = 0`),
      noticed: sql(`UPDATE call SET seen = 1 WHERE ${MINE} AND seq <= ? AND reason = 'missed' AND seen = 0`),
      clear: sql(`UPDATE call SET deleted = 1, number = '', model = '', own = '', label = '' WHERE ${MINE} AND seq <= ?`),
      forgetCalls: sql(`DELETE FROM call WHERE user = ${user} AND seq <= (SELECT seq FROM call WHERE user = ${user} ORDER BY seq DESC LIMIT 1 OFFSET ?)`), // all but so many

      sharing: sql(`SELECT id, version, share_on AS "on", share_paused AS paused, share_day AS day, share_month AS month, share_open AS open, share_key AS hash, share_seq AS seq,
        ${USED('device_id = device.id', TODAY)} AS usedDay, ${USED('device_id = device.id', MONTH)} AS usedMonth FROM device WHERE id = ? AND ${PAIRED}`),
      shared: sql(`SELECT id FROM device WHERE ${PAIRED} AND share_on = 1 AND share_paused = 0 ORDER BY rowid`),
      shares: sql('UPDATE device SET share_on = ? WHERE id = ?'),
      setSharing: sql(`UPDATE device SET share_paused = coalesce(?, share_paused), share_day = coalesce(?, share_day), share_month = coalesce(?, share_month)
        WHERE id = ? AND ${PAIRED}`),
      number: sql('UPDATE device SET share_open = ?, share_key = ? WHERE id = ?'),
      reported: sql('UPDATE device SET share_seq = ? WHERE id = ?'),
      clients: sql(`SELECT id, name, made_at AS made, used_at AS used, ${USED('device_id = c.device_id AND client = c.id', TODAY)} AS usedDay,
        ${USED('device_id = c.device_id AND client = c.id', MONTH)} AS usedMonth FROM share_client c WHERE device_id = ? ORDER BY id`),
      hashes: sql('SELECT id, hash FROM share_client WHERE device_id = ? ORDER BY id'),
      added: sql('SELECT id, name FROM share_client WHERE device_id = ? AND id > ? ORDER BY id'),
      // The time, as with the numbers: somebody can have put an older copy of this file back, and the phone has heard of ids that were given after it.
      addClient: sql(`INSERT INTO share_client (id, device_id, name, hash, made_at)
        VALUES (max(?4, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'share_client'), 0) + 1), ?1, ?2, ?3, ?4) RETURNING id`),
      removeClient: sql(`DELETE FROM share_client WHERE id = ? AND device_id IN (SELECT id FROM device WHERE user = ${user}) RETURNING device_id AS device`),
      // One that has been removed can still have something to report. Any other that is not one of this phone has nothing to say.
      use: sql(`INSERT INTO share_usage (device_id, client, day, down, up, twice) SELECT ?1, ?2, ${TODAY}, ?3, ?4, ?5
        WHERE EXISTS (SELECT 1 FROM share_client WHERE id = ?2 AND device_id = ?1) OR EXISTS (SELECT 1 FROM share_usage WHERE device_id = ?1 AND client = ?2)
        ON CONFLICT DO UPDATE SET down = down + excluded.down, up = up + excluded.up, twice = twice + excluded.twice`),
      usedNow: sql('UPDATE share_client SET used_at = ? WHERE id = ? AND device_id = ?'),
      today: sql(`SELECT ${TODAY} AS day`),
      forgetUsage: sql(`DELETE FROM share_usage WHERE day < date('now', 'localtime', '-400 days') AND device_id IN (SELECT id FROM device WHERE user = ${user})`),

      setting: sql(`SELECT value FROM setting WHERE name = ${NAME}`),
      set: sql(`INSERT INTO setting (name, value) VALUES (${NAME}, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value`),
      unset: sql(`DELETE FROM setting WHERE name = ${NAME}`),
    };
    return {
      user, q, transaction, wipe,
      count: () => ({ ...q.count.get() }), // { unread, seen }
      spent: now => ({ hour: q.parts.get(now - HOUR).n, day: q.parts.get(now - 24 * HOUR).n }),
    };
  }

  return { db, transaction, wipe, tidy, access, of };
}
