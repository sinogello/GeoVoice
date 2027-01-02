package dev.smsrelay.share

import org.json.JSONObject
import java.io.DataInputStream
import java.io.InputStream
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/** What became of a site. Its place in this list is the byte that the relay gets. */
enum class Answer {
    CONNECTED, NO_MOBILE, REFUSED, NO_NAME, NO_SITE, SLOW;

    companion object {
        fun to(problem: Throwable) = when (problem) {
            is NotBound -> NO_MOBILE
            is NotAllowed -> REFUSED
            is UnknownHostException -> NO_NAME
            is SocketTimeoutException, is TimeoutException -> SLOW
            else -> NO_SITE
        }
    }
}

/**
 * One connection to the relay, from beginning to end: [open] makes it, then it is free until the relay has a site for it, and when that site is
 * over it is over as well. Has a thread of its own, and a second one while there is a site. [twice]: it goes over the SIM too.
 */
class Connection(private val host: Host, private val second: Long, val twice: Boolean, private val open: (Sockets) -> Wire) {
    /** Called on the threads of the connection. Nothing in here may block. */
    interface Host {
        fun now(): Long

        /** The mobile network, as soon as it is proven that something gets through it. Null: there is none. */
        fun mobile(): Future<Mobile?>
        fun opened(connection: Connection)
        fun taken(connection: Connection, more: Int)

        /** What became of its site. */
        fun answered(connection: Connection, answer: Answer)

        /** So many bytes have come, from the site or for it. */
        fun passed(connection: Connection, bytes: Int, fromSite: Boolean)

        /** Can come more than once. */
        fun ended(connection: Connection, why: Throwable?)
    }

    /** [limit]: so many seconds it may last. The one for a site is 10 s, and the clock for that ticks once a second. */
    enum class Phase(val limit: Int?) { OPENING(10), FREE(null), TAKEN(9), CONNECTED(null), ENDING(30) }

    @Volatile var phase = Phase.OPENING
        private set
    @Volatile var since = host.now()
        private set

    /** What its site goes through. */
    @Volatile var mobile: Mobile? = null
        private set

    private val sockets = Sockets()
    @Volatile private var udp = false
    @Volatile private var wire: Wire? = null
    private val answered = AtomicBoolean()

    fun start() {
        val started = runCatching {
            shareThread("share relay") {
                val why = runCatching(::run).exceptionOrNull()
                close(why)
                wire?.close()
            }
        }
        started.onFailure(::close) // the phone has no thread left for it
    }

    /** At once and from any thread, whatever it hangs in. */
    fun close(why: Throwable? = null) {
        sockets.close()
        host.ended(this, why)
    }

    /** Comes every second. */
    fun tick() {
        val limit = phase.limit ?: return
        if (host.now() - since < limit * second) return
        if (phase == Phase.TAKEN) answer(Answer.SLOW) else close(SocketTimeoutException())
    }

    /**
     * Only the first answer counts, and after all but one it is over. From any thread, because nothing interrupts a lookup. The result is whether
     * it goes on.
     */
    fun answer(answer: Answer): Boolean {
        if (!answered.compareAndSet(false, true)) return false
        if (!udp) host.answered(this, answer) // there is a socket for UDP as long as there is a network. That says nothing about the sites
        val goesOn = runCatching { wire!!.write(byteArrayOf(answer.ordinal.toByte())) }.isSuccess && answer == Answer.CONNECTED
        if (!goesOn) close()
        return goesOn
    }

    private fun enter(next: Phase) {
        since = host.now()
        phase = next
    }

    private fun run() {
        val wire = open(sockets)
        this.wire = wire
        enter(Phase.FREE)
        host.opened(this)
        val input = DataInputStream(wire.input)
        val order = JSONObject(String(ByteArray(input.readUnsignedShort()).also(input::readFully)))
        udp = order.optBoolean("udp")
        val name = if (udp) "" else order.getString("host")
        val port = if (udp) 0 else order.getInt("port")
        enter(Phase.TAKEN)
        wire.write(byteArrayOf(1))
        host.taken(this, order.optInt("more"))
        val carry = try {
            val end = since + 10 * second // tick() is a little earlier
            val mobile = host.mobile().get(end - host.now(), TimeUnit.MILLISECONDS) ?: throw NotBound()
            this.mobile = mobile
            if (udp) {
                val datagrams = Datagrams(wire, mobile, sockets, { bytes, fromSite -> host.passed(this, bytes, fromSite) }, ::close)
                ({ carry(datagrams) })
            } else {
                val site = mobile.site(name, port, end - host.now(), 3 * second, sockets)
                ({ carry(wire, site) })
            }
        } catch (e: Throwable) {
            answer(Answer.to(e))
            throw e
        }
        enter(Phase.CONNECTED)
        if (answer(Answer.CONNECTED)) carry()
    }

    /** When the client is gone it is over, and so it is if one of the two fails: with UDP nobody else says that he has finished. */
    private fun carry(datagrams: Datagrams) {
        shareThread("share site") { close(runCatching(datagrams::receive).exceptionOrNull()) }
        datagrams.send()
    }

    /** When one side is over, the other one still gets all that has come from it, and learns that it is over. */
    private fun carry(wire: Wire, site: Socket) {
        val back = shareThread("share site") {
            copy(site.getInputStream(), true, wire::write)
            enter(Phase.ENDING)
            wire.finish()
        }
        val output = site.getOutputStream()
        var takes = true
        copy(wire.input, false) { bytes, size ->
            // Reads on if the site takes no more: a connection closed with something unread in it loses what is still on its way to the relay.
            if (takes) takes = runCatching { output.write(bytes, 0, size) }.isSuccess
        }
        enter(Phase.ENDING)
        runCatching { site.shutdownOutput() }
        back.join()
    }

    /** Until either of the two fails. */
    private fun copy(input: InputStream, fromSite: Boolean, write: (ByteArray, Int) -> Unit) = runCatching {
        val bytes = ByteArray(16 * 1024)
        while (true) {
            val size = input.read(bytes)
            if (size == -1) break
            host.passed(this, size, fromSite)
            write(bytes, size)
        }
    }
}

/** With a small stack, because there can be hundreds of them. What gets out of a thread would end the whole process. */
fun shareThread(name: String, task: () -> Unit) = Thread(null, { runCatching(task) }, name, 256 * 1024).apply { start() }
