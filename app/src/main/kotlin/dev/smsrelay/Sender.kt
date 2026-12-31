package dev.smsrelay

/** An SMS from the page, as the server offers it. */
data class Item(val id: String, val sub: Int, val to: String, val text: String, val expired: Boolean)

/** One of the owner's numbers: a SIM that is in the phone now. `country` as Android has it, e.g. `cn`. */
data class Line(val sub: Int, val slot: Int, val carrier: String, val name: String, val number: String, val country: String)

/** The part of the phone that sends SMS. */
interface Radio {
    fun allowed(): Boolean

    /** The SIMs that are in the phone now, or null if the app may not read them. */
    fun lines(): List<Line>?
    fun split(sub: Int, text: String): List<String>

    /** If it throws, nothing has gone out. Else each part gets a result later, by [Store.result]. */
    fun send(id: String, sub: Int, to: String, parts: List<String>)
}

object SendRules {
    private const val SENT = -1

    // Android's results after which certainly nothing went out. After any other one the SMS may have arrived all the same.
    private val notSent = setOf(2, 4, 5, 6, 7, 8, 28, 29, 32, 33, 102, 104, 107, 109, 110, 114, 116, 117, 120, 134)

    /** State and error of an SMS once all of its parts have a result. */
    fun outcome(results: List<Int>): Pair<String, String?> {
        val bad = results.filter { it != SENT }
        val unclear = bad.firstOrNull { it !in notSent }
        return when {
            bad.isEmpty() -> "sent" to null
            unclear != null -> "unknown" to "other:$unclear"
            bad.size < results.size -> "failed" to "partial:${bad[0]}"
            else -> "failed" to "${word(bad[0])}:${bad[0]}"
        }
    }

    private fun word(result: Int) = when (result) {
        2 -> "radio_off"
        4, 116 -> "no_service"
        5 -> "limit"
        7, 8 -> "short_number"
        102 -> "rejected"
        120, 134 -> "no_line"
        else -> "other"
    }
}

/** Sends SMS from the page: each at most once, one after the other, and never through another SIM than the chosen one. */
class Sender(private val store: Store, private val radio: Radio, private val sinceBoot: () -> Long) {

    /** False: not yet. Nothing was written down, and the server will offer it again. */
    fun take(item: Item): Boolean {
        if (store.knows(item.id)) return true.also { store.reportAgain(item.id) }
        fun refuse(error: String) = true.also { store.refuse(item.id, error) }

        if (item.expired) return refuse("expired")
        if (!radio.allowed()) return refuse("no_permission")
        val number = NumberRules.clean(item.to)
        NumberRules.refusal(number)?.let { return refuse(it) }
        val lines = radio.lines() ?: return refuse("no_permission")
        val line = lines.find { it.sub == item.sub }
        // Shortly after a restart Android does not know the SIMs yet.
        if (line == null) return if (sinceBoot() < SIM_WAIT_MS) false else refuse("no_line")
        if (NumberRules.isShort(number, line.country)) return refuse("short_number")
        // Android 17 may hand an SMS to the default SMS app to go out as RCS, and loses or doubles one that comes in between.
        if (store.inFlight(RESULT_WAIT_MS)) return false
        val parts = radio.split(item.sub, item.text)
        if (parts.size > PARTS_A_MINUTE) return refuse("limit")
        if (store.partsWithin(MINUTE_MS) + parts.size > PARTS_A_MINUTE) return false
        if (store.partsWithin(60 * MINUTE_MS) + parts.size > PARTS_AN_HOUR) return refuse("limit")
        if (store.partsWithin(24 * 60 * MINUTE_MS) + parts.size > PARTS_A_DAY) return refuse("limit")

        store.claim(item.id, parts.size)
        try {
            radio.send(item.id, item.sub, number, parts)
        } catch (_: Exception) {
            store.failed(item.id, "other")
        }
        return true
    }

    companion object {
        private const val MINUTE_MS = 60_000L
        private const val SIM_WAIT_MS = 3 * MINUTE_MS
        private const val RESULT_WAIT_MS = 2 * MINUTE_MS

        // From 30 on Android asks on the phone's screen.
        const val PARTS_A_MINUTE = 25

        // A bit above the server's 60 and 200: this is for a server that has gone mad.
        const val PARTS_AN_HOUR = 75
        const val PARTS_A_DAY = 240
    }
}
