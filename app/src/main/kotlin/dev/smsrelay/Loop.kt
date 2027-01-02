package dev.smsrelay

import org.json.JSONObject
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Keeps one request open to the server: uploads what has happened, then waits for something to send.
 *
 * It has one thread. The phone sleeps while it waits, and then no timeout counts, so behind every wait stands the alarm: it ends
 * whatever the thread is waiting for. [wake] and [networkChanged] end a wait early.
 */
class Loop(private val store: Store, private val sender: Sender, private val host: Host) {

    interface Host {
        /** Milliseconds, also while the phone sleeps. */
        fun now(): Long
        fun pairing(): Pairing?

        /** Paired, and nothing speaks against talking to the server now. */
        fun wanted(): Boolean
        fun phone(): JSONObject

        /** Has [onAlarm] called in [ms], in place of any earlier alarm. */
        fun alarm(ms: Long)
        fun stayAwake(on: Boolean)

        /** The server does not know this token. */
        fun rejected(pairing: Pairing)

        /** The server has another address, and knows this phone there. */
        fun moved(to: Pairing)

        /** The owner has done it on the page. Must be on disk when it returns, because the server is told that it is done. */
        fun switchTelegram(on: Boolean)

        /** What the server says about sharing mobile data. Null: it does not offer that. Must not wait for anything. */
        fun share(wish: ShareWish?)
        fun uploaded(events: List<Store.Event>)
        fun ended()
    }

    private enum class Why { NEWS, NETWORK, ALARM, STOP }
    private class Cut(val why: Why) : Exception()

    /** [firm]: news does not end it. */
    private class Pause(val ms: Long, val firm: Boolean = false)

    private val turn = Any() // held for a whole round: there is never more than one
    private val lock = ReentrantLock() // for what follows
    private val changed = lock.newCondition()
    private var owner: Any? = null // who may talk to the server: the thread of the loop, or the hourly job for one round
    private var request: ServerApi? = null
    private var holding = false // `request` only waits for something to send
    private var cut: Why? = null
    private var news = false
    private var newNetwork = false
    private var deadline = 0L
    private var hold = HOLD_S
    private var silences = 0 // held requests in a row whose answer never came
    private var failures = 0
    private var failingSince = 0L

    // Only for the one whose turn it is.
    private var queued = false // the server has something that has to wait for its turn
    private var switched: Boolean? = null // what Telegram was switched to on the page, until the server knows that it is done
    private val answers = ArrayDeque<Long>()
    private var asked = false // the request is out, only the answer is missing

    /** For the owner: whether the server answers, and if not, why. */
    @Volatile var connected = false
        private set
    @Volatile var problem: Throwable? = null
        private set

    val running: Boolean get() = lock.withLock { owner is Thread }

    fun start(): Unit = lock.withLock {
        if (owner is Thread) return
        connected = false
        problem = null
        failures = 0
        owner = Thread({ run() }, "web").also { it.start() }
    }

    fun stop() = lock.withLock {
        owner = null
        interrupt(Why.STOP)
    }

    /** Something new is in the store. */
    fun wake() = lock.withLock {
        news = true
        interrupt(Why.NEWS)
    }

    fun networkChanged() = lock.withLock {
        newNetwork = true
        hold = HOLD_S
        silences = 0
        failures = 0
        interrupt(Why.NETWORK)
    }

    fun onAlarm() = lock.withLock {
        if (host.now() >= deadline) interrupt(Why.ALARM) // else it was meant for an earlier wait
    }

    /** Runs [block] while nobody talks to the server. */
    fun alone(block: () -> Unit) {
        stop()
        synchronized(turn) { block() }
    }

    /**
     * Gives the server the address [address], if it knows this phone there. Throws if not, and then nothing has changed.
     * The loop does not run afterwards, whatever came of it.
     */
    fun move(address: String) = alone {
        val pairing = checkNotNull(host.pairing())
        ServerApi(address).look()
        ServerApi(address, pairing.token).sync(0, host.phone(), emptyList()) {} // what it wants comes again with the next request
        check(host.pairing() == pairing) // else the owner has given it up in the meantime
        host.moved(Pairing(address, pairing.token))
    }

    /** One round that does not wait for anything, for the hourly job. True if the server has answered. */
    fun once(): Boolean {
        val me = Any()
        synchronized(turn) {
            lock.withLock {
                if (owner != null) return false
                owner = me
            }
            try {
                round(me, mayHold = false)
                return connected
            } finally {
                leave(me)
            }
        }
    }

    private fun run() {
        val me = Thread.currentThread()
        try {
            while (lock.withLock { owner === me } && host.wanted()) {
                synchronized(turn) { round(me, mayHold = true) }?.let { rest(me, it) }
            }
        } catch (_: Throwable) {
            // Not even waiting works. The hourly job starts again.
        } finally {
            leave(me)
            host.ended()
        }
    }

    private fun leave(me: Any) = lock.withLock {
        if (owner === me) owner = null
        if (owner == null) {
            connected = false
            host.stayAwake(false)
        }
    }

    private fun interrupt(why: Why) {
        if (why != Why.STOP && owner != null) host.stayAwake(true)
        if (why != Why.NEWS || holding) request?.let {
            if (cut == null) cut = why
            it.cut()
        }
        changed.signalAll()
    }

    private fun rest(me: Any, pause: Pause) {
        lock.withLock { deadline = host.now() + pause.ms }
        host.alarm(pause.ms)
        lock.withLock {
            while (owner === me && (pause.firm || !news && !newNetwork)) {
                val left = deadline - host.now()
                if (left <= 0) break
                host.stayAwake(false)
                changed.await(left + 1000, TimeUnit.MILLISECONDS)
            }
        }
    }

    /** Returns the pause after it, or null for none. */
    private fun round(me: Any, mayHold: Boolean): Pause? {
        lock.withLock {
            news = false
            newNetwork = false
        }
        try {
            host.stayAwake(true)
            val pairing = host.pairing() ?: return null
            try {
                store.sweep()
                upload(me, pairing)
                // The first request shows at once whether everything works, so it does not wait.
                val wait = if (mayHold && connected && !queued) lock.withLock { hold } else 0
                val began = host.now()
                val answer = try {
                    ask(me, pairing, wait, emptyList()).also { if (wait > 0) lock.withLock { silences = 0 } }
                } catch (e: Exception) {
                    if (wait > 0 && isJustSilence(e, host.now() - began)) null else throw e
                }
                connected = true
                problem = null
                queued = false
                // An answer that was read late is out of date, `expired` in it and the switch as well. The server offers it again.
                if (answer != null && host.now() - began <= (wait + 60) * 1000L) queued = !handle(me, pairing, answer)
                if (queued || switched != null) upload(me, pairing)
                lock.withLock { failures = 0 }
                return if (answer != null && tooFast()) Pause(60_000, firm = true) else if (queued) Pause(30_000) else null
            } catch (e: ServerException) {
                if (e.code != 401) throw e
                connected = false
                host.rejected(pairing)
                return null
            }
        } catch (e: Cut) {
            return when (e.why) {
                Why.ALARM -> failed(SocketTimeoutException())
                Why.NETWORK -> if (tooFast()) Pause(60_000, firm = true) else null
                Why.NEWS, Why.STOP -> null
            }
        } catch (e: Throwable) {
            return failed(e)
        }
    }

    /** Tells the server everything it has not confirmed. What it wants sent in return comes again with the next request. */
    private fun upload(me: Any, pairing: Pairing) {
        while (true) {
            val events = store.first(MAX_EVENTS, MAX_BYTES)
            if (events.isEmpty()) break
            if (post(me, pairing, events)) continue
            for (event in events) {
                if (post(me, pairing, listOf(event))) continue
                ask(me, pairing, 0, emptyList()) // if it does not even take this, it is not because of the event
                store.setAside(event)
            }
        }
        if (switched != null) ask(me, pairing, 0, emptyList())
    }

    /** False if the server does not accept what is in it. */
    private fun post(me: Any, pairing: Pairing, events: List<Store.Event>): Boolean {
        val answer = try {
            ask(me, pairing, 0, events.map { it.body })
        } catch (e: ServerException) {
            if (e.code == 400 || e.code == 413) return false
            throw e
        }
        if (host.pairing() != pairing) throw Cut(Why.STOP)
        store.confirm(events)
        connected = true
        lock.withLock { failures = 0 }
        host.uploaded(events)
        share(answer) // the next request can be held for four minutes, and the app would not know for so long whether the server offers it
        return true
    }

    /** Whatever is wrong with that, the SMS go on. */
    private fun share(answer: Answer) {
        try {
            host.share(answer.share)
        } catch (_: Throwable) {
        }
    }

    /** False if something has to wait for its turn. */
    private fun handle(me: Any, pairing: Pairing, answer: Answer): Boolean {
        fun stopIfOver() {
            if (host.pairing() != pairing || lock.withLock { owner !== me }) throw Cut(Why.STOP)
        }
        stopIfOver()
        answer.telegram?.let {
            host.switchTelegram(it)
            switched = it
        }
        share(answer)
        for (item in answer.send) {
            stopIfOver()
            if (!sender.take(item)) return false
        }
        return true
    }

    private fun ask(me: Any, pairing: Pairing, wait: Int, events: List<String>): Answer {
        val api = ServerApi(pairing.address, pairing.token)
        val phone = host.phone()
        // First that it is done, even if the owner has switched it back here since: else the server would ask for it again.
        if (switched != null && !phone.isNull("telegram")) phone.put("telegram", switched)
        val limit = if (wait > 0) (wait + 25) * 1000L else 60_000L
        host.stayAwake(true)
        lock.withLock {
            if (owner !== me || host.pairing() != pairing) throw Cut(Why.STOP)
            if (wait > 0 && news) throw Cut(Why.NEWS)
            request = api
            holding = wait > 0
            cut = null
            deadline = host.now() + limit
        }
        asked = false
        try {
            host.alarm(limit)
            return api.sync(wait, phone, events) {
                asked = true
                if (wait > 0) lock.withLock { if (cut == null) host.stayAwake(false) }
            }.also { switched = null }
        } catch (e: Exception) {
            throw lock.withLock { cut }?.let { Cut(it) } ?: e
        } finally {
            lock.withLock { request = null }
            host.stayAwake(true)
        }
    }

    /**
     * Something on the way ends connections that are quiet for long, or they die without a word. That is no failure: the next request
     * shows how things are. If only the alarm notices it, or before it the read timeout of a phone that is awake, a shorter wait may
     * keep the phone within reach. But a request that never got out is a failure: with a VPN app that has lost its own server, every
     * connection opens and then hangs.
     */
    private fun isJustSilence(e: Exception, after: Long): Boolean = lock.withLock {
        if (!asked || after <= 30_000 || e is ServerException && e.code == 401 || e is Cut && e.why != Why.ALARM) return false
        if (e !is Cut && e !is SocketTimeoutException) silences = 0
        else if (++silences == 2) {
            silences = 0
            hold = maxOf(hold / 2, 60)
        }
        return true
    }

    private fun failed(e: Throwable): Pause = lock.withLock {
        connected = false
        problem = e
        if (failures++ == 0) failingSince = host.now()
        val pause = if (host.now() - failingSince >= 3_600_000) 300 else PAUSES_S[minOf(failures, PAUSES_S.size) - 1]
        Pause(pause * 1000L)
    }

    /** The server answers at once again and again: something is wrong there or here, and it must not empty the battery. */
    private fun tooFast(): Boolean {
        val now = host.now()
        answers.addLast(now)
        while (now - answers.first() >= 60_000) answers.removeFirst()
        return (answers.size > 20).also { if (it) answers.clear() }
    }

    companion object {
        const val HOLD_S = 240
        const val MAX_EVENTS = 20
        const val MAX_BYTES = 256 * 1024
        private val PAUSES_S = listOf(2, 5, 15, 30, 60)
    }
}
