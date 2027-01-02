package dev.smsrelay.share

import dev.smsrelay.share.Connection.Phase
import java.util.concurrent.Future

/** The connections to the relay. Some are always free, so that a site need not wait for one. Everything in here runs on the worker of the [Engine]. */
class Pool(private val second: Long, private val now: () -> Long, private val later: (Long, () -> Unit) -> Future<*>) {
    private val all = LinkedHashSet<Connection>()
    private var make: (() -> Connection)? = null
    private var more = 0
    private var failures = 0
    private var pause: Future<*>? = null

    val free get() = all.count { it.phase == Phase.FREE }
    val busy get() = all.count { it.phase > Phase.FREE }

    operator fun contains(connection: Connection) = connection in all

    /** From now on [make] makes them, and the free ones from before are of no use any more. Null: none can be made. */
    fun use(make: (() -> Connection)?) {
        this.make = make
        close { it.phase <= Phase.FREE }
        more = 0
        failures = 0
        pause?.cancel(false)
        pause = null
    }

    /** Opens as many as are missing. */
    fun fill() = open(minOf(MOST, FREE + more) - all.count { it.phase <= Phase.FREE })

    private fun open(count: Int) {
        val make = make ?: return
        if (pause == null) repeat(count) { all += make().also(Connection::start) }
    }

    /** One has got a site. [more] others wait for one. */
    fun taken(more: Int) {
        this.more = more.coerceIn(0, MOST)
        failures = 0
    }

    /** It is over. The result is whether something is wrong with the way to the relay: then there is a pause before [fill] opens more. */
    fun ended(connection: Connection): Boolean {
        if (!all.remove(connection) || connection.phase > Phase.FREE) return false
        if (connection.phase == Phase.FREE && now() - connection.since >= 10 * second) failures = 0
        if (pause != null) return true // those that fail together count once
        pause = later(PAUSES[minOf(failures++, PAUSES.lastIndex)] * second) { pause = null }
        return true
    }

    /** Closes them at once. A site that still waits for its answer gets one. */
    fun close(which: (Connection) -> Boolean = { true }) = all.filter(which).forEach {
        all -= it
        if (it.phase > Phase.FREE) it.answer(Answer.NO_MOBILE)
        it.close()
    }

    /**
     * A router on the way may forget one that is quiet, some of them after less than a minute, and nobody would notice. So one that gets old makes room,
     * one at a time. And one of them is always new: the relay takes that first.
     */
    fun tick() {
        all.forEach(Connection::tick)
        val near = all.filter { it.phase <= Phase.FREE } // also those that are being opened
        near.firstOrNull { it.phase == Phase.FREE && now() - it.since >= OLD * second }?.let { old -> close { it === old } }
        if (near.size in 1 until MOST && near.all { it.phase == Phase.FREE && now() - it.since >= NEW * second }) open(1)
    }

    private companion object {
        const val NEW = 15
        const val OLD = 120
        const val FREE = 8
        const val MOST = 32
        val PAUSES = listOf(1, 2, 5, 10)
    }
}
