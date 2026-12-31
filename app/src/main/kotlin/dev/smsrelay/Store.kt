package dev.smsrelay

import org.json.JSONObject
import java.util.UUID

/** The little of SQLite that [Store] needs, so that it can be tested without a phone. It makes the [Store.TABLES] when the file is new. */
interface Db {
    interface Row {
        fun long(column: Int): Long
        fun text(column: Int): String?
    }

    fun exec(sql: String, vararg args: Any?)
    fun <T> query(sql: String, vararg args: Any?, read: (Row) -> T): List<T>

    /** All or nothing, and on disk when it returns. */
    fun <T> transaction(block: () -> T): T
}

/**
 * What must not get lost: events the server has not confirmed yet, and what has become of every SMS from the page.
 * No network and no SmsManager inside a transaction: receivers on the main thread would have to wait for it.
 */
class Store(private val db: Db, private val boot: Int, private val clock: () -> Long) {

    class Event(val seq: Long, val body: String)

    /** Received SMS: not uploaded yet, refused by the server, given up because there were too many. */
    data class Counts(val waiting: Int, val refused: Int, val lost: Int)

    // ---- events on their way to the server

    fun received(sms: IncomingSms) = db.transaction {
        add(
            null,
            JSONObject().put("type", "sms.received").put("id", UUID.randomUUID().toString())
                .put("from", sms.from).put("text", sms.body).put("at", sms.receivedAt).put("sentAt", sms.sentAt ?: JSONObject.NULL)
                .put("sub", sms.subId.takeIf { it >= 0 } ?: JSONObject.NULL)
                .put("slot", sms.slot.takeIf { it >= 0 } ?: JSONObject.NULL),
        )
    }

    /** The oldest events, at least one if there are any. */
    fun first(count: Int, bytes: Int): List<Event> {
        var size = 0
        return db.query("SELECT seq, body FROM outbox WHERE refused = 0 ORDER BY seq LIMIT $count") { Event(it.long(0), it.text(1)!!) }
            .filterIndexed { i, event ->
                size += event.body.toByteArray().size + 1
                i == 0 || size <= bytes
            }
    }

    fun confirm(events: List<Event>) = db.transaction { events.forEach { db.exec("DELETE FROM outbox WHERE seq = ?", it.seq) } }

    /** The server does not take this one. It must not hold up the others. */
    fun setAside(event: Event) = db.exec("UPDATE outbox SET refused = 1 WHERE seq = ?", event.seq)

    /** Another version of the server or of this app may do better. */
    fun retryRefused() = db.exec("UPDATE outbox SET refused = 0 WHERE refused = 1")

    fun counts() = Counts(
        number("SELECT COUNT(*) FROM outbox WHERE outgoing IS NULL AND refused = 0"),
        number("SELECT COUNT(*) FROM outbox WHERE outgoing IS NULL AND refused = 1"),
        number("SELECT COUNT(*) FROM lost"),
    )

    private fun add(outgoing: String?, body: JSONObject) {
        db.exec("INSERT INTO outbox(outgoing, body) VALUES(?, ?)", outgoing, body.toString())
        val over = number("SELECT COUNT(*) FROM outbox") - MAX_EVENTS
        if (over <= 0) return
        for (seq in db.query("SELECT seq FROM outbox WHERE outgoing IS NULL ORDER BY seq LIMIT $over") { it.long(0) }) {
            db.exec("DELETE FROM outbox WHERE seq = ?", seq)
            db.exec("INSERT INTO lost(at) VALUES(?)", clock())
        }
    }

    // ---- SMS from the page. An id is never forgotten while the phone is paired: it is what keeps an SMS from going out twice.

    fun knows(id: String) = number("SELECT COUNT(*) FROM outgoing WHERE id = ?", id) > 0

    /** Before SmsManager is called. Throws if the id is known already. */
    fun claim(id: String, parts: Int) = enter(id, "accepted", null, parts)

    fun refuse(id: String, error: String) = enter(id, "failed", error, 0)

    private fun enter(id: String, state: String, error: String?, parts: Int) = db.transaction {
        db.exec("INSERT INTO outgoing(id, state, error, parts, boot, at) VALUES(?, ?, ?, ?, ?, ?)", id, state, error, parts, boot, clock())
        report(id, state, error)
    }

    fun failed(id: String, error: String) = db.transaction { settle(id, "failed", error) }

    /**
     * The server asks again about one we know: tell it once more, unless that is waiting already. Or set aside: a server that refuses
     * a report and goes on asking would fill the table with them, and push out SMS.
     */
    fun reportAgain(id: String) = db.transaction {
        if (number("SELECT COUNT(*) FROM outbox WHERE outgoing = ?", id) == 0) {
            db.query("SELECT state, error FROM outgoing WHERE id = ?", id) { it.text(0)!! to it.text(1) }
                .forEach { (state, error) -> report(id, state, error) }
        }
    }

    /** Android's result for one part. It also counts if it comes late. True if there is something new for the server. */
    fun result(id: String, part: Int, code: Int): Boolean = db.transaction {
        val (state, parts) = db.query("SELECT state, parts FROM outgoing WHERE id = ?", id) { it.text(0)!! to it.long(1).toInt() }
            .firstOrNull() ?: return@transaction false
        db.exec("INSERT OR REPLACE INTO outgoing_part(id, part, result) VALUES(?, ?, ?)", id, part, code)
        val results = db.query("SELECT result FROM outgoing_part WHERE id = ? ORDER BY part", id) { it.long(0).toInt() }
        if (results.size < parts) return@transaction false
        val (next, error) = SendRules.outcome(results)
        if (next == state) return@transaction false
        settle(id, next, error)
        true
    }

    /** Gives up on results that will not come: a restart of the phone forgets them. */
    fun sweep() {
        val now = clock()
        val where = "state = 'accepted' AND NOT (boot = ? AND at BETWEEN ? AND ?)"
        val late = db.query("SELECT id FROM outgoing WHERE $where", boot, now - NO_RESULT_MS, now) { it.text(0)!! }
        if (late.isNotEmpty()) db.transaction {
            // Asked again in here: a result may have come in between.
            db.query("SELECT id FROM outgoing WHERE $where", boot, now - NO_RESULT_MS, now) { it.text(0)!! }
                .forEach { settle(it, "unknown", "no_result") }
        }
    }

    /** An SMS was handed to Android less than [ms] ago and not all of its parts have a result. */
    fun inFlight(ms: Long): Boolean {
        val now = clock()
        return number("SELECT COUNT(*) FROM outgoing WHERE state = 'accepted' AND boot = ? AND at BETWEEN ? AND ?", boot, now - ms, now) > 0
    }

    fun partsWithin(ms: Long): Int {
        val now = clock()
        return number("SELECT COALESCE(SUM(parts), 0) FROM outgoing WHERE at BETWEEN ? AND ?", now - ms, now)
    }

    fun clear() = db.transaction { listOf("outbox", "outgoing", "outgoing_part", "lost").forEach { db.exec("DELETE FROM $it") } }

    private fun settle(id: String, state: String, error: String?) {
        db.exec("UPDATE outgoing SET state = ?, error = ? WHERE id = ?", state, error, id)
        report(id, state, error)
    }

    private fun report(id: String, state: String, error: String?) =
        add(id, JSONObject().put("type", "sms.status").put("id", id).put("state", state).put("error", error ?: JSONObject.NULL))

    private fun number(sql: String, vararg args: Any?): Int = db.query(sql, *args) { it.long(0).toInt() }.single()

    companion object {
        /** What a new database needs, see [Db]. */
        val TABLES = listOf(
            // `outgoing` is the id of the SMS from the page whose state this is, or null for a received SMS.
            // Without AUTOINCREMENT a seq is used again, and a confirmation could delete an event that came after it.
            "CREATE TABLE outbox(seq INTEGER PRIMARY KEY AUTOINCREMENT, outgoing TEXT, refused INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL)",
            "CREATE TABLE outgoing(id TEXT NOT NULL PRIMARY KEY, state TEXT NOT NULL, error TEXT, " +
                "parts INTEGER NOT NULL, boot INTEGER NOT NULL, at INTEGER NOT NULL)",
            "CREATE TABLE outgoing_part(id TEXT NOT NULL, part INTEGER NOT NULL, result INTEGER NOT NULL, PRIMARY KEY(id, part))",
            "CREATE TABLE lost(at INTEGER NOT NULL)",
        )
        const val MAX_EVENTS = 1000
        const val NO_RESULT_MS = 10 * 60_000L
    }
}
