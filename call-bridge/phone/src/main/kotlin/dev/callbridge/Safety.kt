package dev.callbridge

import kotlin.concurrent.thread

/**
 * When a call has to end by itself (rules 3 and 5 of the contract). The facts are written by the threads that learn
 * them, not through the executor, so the watchdog can trust them even if the executor hangs.
 */
class Limits(private val now: () -> Long) {
    private class Rtc(val up: Boolean, val since: Long, val patience: Long)

    @Volatile private var rtc = Rtc(false, 0, 0)
    @Volatile private var socketDownAt: Long? = now()
    @Volatile private var startedAt: Long? = null

    /** The SIM call that must not be left alone. */
    @Volatile var line: Line? = null
    /** The executor has started to end the call. */
    @Volatile var ending = false
    /** Goes up with every tick of the executor during a call. */
    @Volatile var beats = 0

    val running get() = startedAt != null
    val connected get() = rtc.up

    fun begin() {
        val t = now()
        rtc = Rtc(false, t, CONNECT_MS)
        ending = false
        startedAt = t
    }

    fun finish() {
        startedAt = null
        line = null
    }

    fun rtcUp() { rtc = Rtc(true, now(), 0) }
    fun rtcDown() { if (rtc.up) rtc = Rtc(false, now(), DROPPED_MS) }
    fun rtcFailed() { rtc = Rtc(false, now(), 0) }

    fun socketUp() { socketDownAt = null }
    fun socketDown() { if (socketDownAt == null) socketDownAt = now() }

    /** The reason to end the running call, or null. */
    fun breach(): String? {
        val start = startedAt ?: return null
        val t = now()
        val rtc = rtc
        val gone = socketDownAt
        return when {
            !rtc.up && t - rtc.since >= rtc.patience -> "rtc_failed"
            gone != null && t - gone >= SOCKET_MS -> "phone_lost"
            t - start >= CALL_MS -> "time_limit"
            else -> null
        }
    }

    companion object {
        const val CALL_MS = 2 * 3600_000L
        private const val CONNECT_MS = 15_000L
        private const val DROPPED_MS = 12_000L
        private const val SOCKET_MS = 30_000L
    }
}

/** Enforces the limits when the executor does not. [die] ends the SIM call and the process, without the executor. */
class Watchdog(private val limits: Limits, private val die: (String) -> Unit) {
    private var lastBeat = 0
    private var stuck = 0
    private var overdue = 0

    fun start() = thread(name = "watchdog", isDaemon = true) {
        while (true) {
            Thread.sleep(1_000)
            check()
        }
    }

    /** Once a second. It counts its own rounds, so a phone that was asleep does not look like a stuck executor. */
    fun check() {
        val beat = limits.beats
        stuck = if (limits.running && beat == lastBeat) stuck + 1 else 0
        lastBeat = beat
        overdue = if (!limits.ending && limits.breach() != null) overdue + 1 else 0
        when {
            stuck >= STUCK_S -> die("执行线程 $STUCK_S 秒没有响应")
            overdue >= OVERDUE_S -> die("通话超过限制却没有被挂断")
        }
    }

    private companion object {
        const val STUCK_S = 20      // longer than the slowest honest step: a few shell commands with their timeouts
        const val OVERDUE_S = 5
    }
}
