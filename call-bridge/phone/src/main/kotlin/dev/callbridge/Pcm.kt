package dev.callbridge

import java.nio.ShortBuffer
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs

/** The loudest sample since the last look, 0..1. Written by an audio thread, read by the executor. */
class Meter {
    private val peak = AtomicInteger()

    fun add(pcm: ShortBuffer): Int {
        var max = 0
        for (i in 0 until pcm.limit()) max = maxOf(max, abs(pcm[i].toInt()))
        peak.accumulateAndGet(max, ::maxOf)
        return max
    }

    fun take() = peak.getAndSet(0) / 32768.0
}

/** Keeps a thread from running ahead of real time: how long to wait after a step. A late one may catch up a little. */
class Pace(private val now: () -> Long = System::nanoTime) {
    private var due: Long? = null

    fun waitNs(stepNs: Long): Long {
        val t = now()
        val next = maxOf(due ?: t, t - SLACK_NS) + stepNs
        due = next
        return maxOf(0, next - t)
    }

    private companion object { const val SLACK_NS = 50_000_000L }
}

/** Gives everything back [delay] samples later. Fed in stereo by the playout thread, drained in mono by the record thread. */
class EchoLine(private val delay: Int = 48_000) {
    private val ring = ShortArray(delay + delay / 5)    // the spare part absorbs the drift between the two threads
    private var start = 0
    private var size = 0
    private var flowing = false

    @Synchronized fun put(stereo: ShortBuffer) {
        for (i in 0 until stereo.limit() / 2) {
            if (size == ring.size) drop()
            ring[(start + size++) % ring.size] = ((stereo[2 * i] + stereo[2 * i + 1]) / 2).toShort()
        }
        if (size >= delay) flowing = true
    }

    @Synchronized fun take(mono: ShortBuffer) {
        for (i in 0 until mono.limit()) {
            if (size == 0) flowing = false
            mono.put(i, if (flowing) drop() else 0)
        }
    }

    private fun drop(): Short {
        val sample = ring[start]
        start = (start + 1) % ring.size
        size--
        return sample
    }
}
