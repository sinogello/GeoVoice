package dev.smsrelay.share

import dev.smsrelay.share.Connection.Phase
import dev.smsrelay.share.ShareState.FAILED
import dev.smsrelay.share.ShareState.IDLE
import dev.smsrelay.share.ShareState.READY
import dev.smsrelay.share.ShareState.STARTING
import java.net.SocketTimeoutException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Future
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLSocketFactory

/** What the [Engine] needs from Android. */
interface Phone {
    /** In ms, and it goes on while the phone sleeps. */
    fun now(): Long

    /** Mobile data is switched off, there is no SIM, or flight mode is on. Whoever asks for the mobile network then gets no answer at all. */
    fun mobileOff(): Boolean

    /**
     * Asks for the mobile network until the result is closed. [changed] gets it on some thread, again when something about it is different, and
     * null when it is gone.
     */
    fun mobile(changed: (Mobile?) -> Unit): AutoCloseable

    /** The subscription id of the SIM that mobile data goes through now, -1 if that is not known. */
    fun sim(): Int

    /** Comes again every 10 s while it is to stay awake, so that it can have a time limit. */
    fun stayAwake(on: Boolean)
    fun report(report: Report)
    fun log(text: String)
}

/**
 * Shares the mobile data as long as there is an [Order] for it, see "Sharing mobile data" in PROTOCOL.md. It knows what is going on, [Pool] has the
 * connections, and each [Connection] sees to its own site. [second]: in ms, the tests have a shorter one.
 */
class Engine(
    private val phone: Phone, private val second: Long = 1_000, private val tls: () -> SSLSocketFactory = { SSLSocketFactory.getDefault() as SSLSocketFactory },
) : AutoCloseable {
    private val worker = ScheduledThreadPoolExecutor(1, { Thread(it, "share") }, ThreadPoolExecutor.DiscardPolicy()) // everything below runs on it
    private val pool = Pool(second, phone::now, ::later)
    private var clock: Future<*>? = null // every second a tick(), from the order until there is nothing left to do
    private var ticks = 0L

    private var order: Order? = null
    private var way: Way? = null // to the server
    private var number = 0L
    private var state = IDLE
    private var why: ShareTrouble? = null
    private var good = 0L // when all was last as it should be

    private var request: AutoCloseable? = null
    private var requests = 0
    private var requested = 0L
    private var mobile: Mobile? = null
    private var proven = false
    private var question: Sockets? = null // on its way to the server over the mobile network: does anything get through, and from which address?
    private var asked = 0L
    private var missed = 0 // so many sites in a row could not be had
    private var address = ""
    private var addressSim = -1 // whose address that is
    private var sim = -1

    private var reached = false // the relay, with this order
    private var serverTrouble: Throwable? = null
    private var mobileTrouble: Throwable? = null

    private var told: Report? = null
    private val used = AtomicLong()
    @Volatile private var lastData = 0L
    @Volatile private var heard = 0L // when the last of it has come from a site
    @Volatile private var gate = CompletableFuture<Mobile?>() // where the sites wait for the mobile network

    /** From any thread, like [stop] and [close]. [server] is the network in the order. */
    fun order(order: Order, server: Way?) = post {
        val last = this.order
        if (last != null && order.open < last.open) return@post
        this.order = order
        way = server
        number = order.open
        told = null // who listens from now on has heard nothing yet
        when {
            last == null || order.open > last.open -> begin()
            state != IDLE && order.copy(roaming = last.roaming) != last -> connect()
        }
        prove()
    }

    fun stop() = post {
        end()
        order = null
    }

    override fun close() = post {
        end()
        worker.shutdownNow()
    }

    private fun begin() {
        good = phone.now()
        lastData = good
        doubt()
        say(STARTING)
        connect()
        if (clock == null) clock = worker.scheduleWithFixedDelay(guarded(::tick), second, second, TimeUnit.MILLISECONDS)
    }

    private fun end() {
        pool.close()
        pool.use(null)
        say(IDLE)
    }

    private fun tick() {
        look() // first: who still waits when it fails is to hear that there is no mobile network, and not that the site is slow
        val now = phone.now()
        ticks++
        sim = phone.sim()
        pool.tick()
        if (question != null && now - asked >= 10 * second) answered(Result.failure(SocketTimeoutException()))
        if (now - lastData >= 300 * second) end()
        if (question == null && (state != FAILED || ticks % 10 == 0L)) prove()
        if (ticks % 10 == 0L && isAwake) phone.stayAwake(true)
        tell(true)
    }

    /** After everything that happens. */
    private fun look() {
        if (proven && pool.free > 0) ready()
        if (isAwake && phone.now() - good >= 9 * second) fail(trouble()) // the number is a little older than the order
        if (isAwake || state == FAILED && proven) pool.fill()
        val isOver = state == IDLE && pool.busy == 0
        if (isOver) release()
        tell(isOver) // no tick() comes after this one, and the main process lets go only when it has heard that nothing is in use any more
    }

    // The relay

    /** The free connections from before are of no use any more. From now on they are made like this. */
    private fun connect() {
        val order = order!!
        val way = way
        val server = Server(order.address, order.key, tls)
        reached = false
        serverTrouble = null
        val make = {
            Connection(host, second, order.mobile) { server.connection(way!!, "${order.open}.${order.count}", order.mobile, 10 * second, 3 * second, it) }
        }
        pool.use(make.takeIf { way != null })
    }

    private val host = object : Connection.Host {
        override fun now() = phone.now()
        override fun mobile() = gate

        override fun opened(connection: Connection) = post {
            if (connection !in pool) return@post
            reached = true
            serverTrouble = null
            if (proven) ready() // look() may see it only when it has a site already
        }

        override fun taken(connection: Connection, more: Int) = post {
            pool.taken(more)
            lastData = phone.now()
        }

        override fun answered(connection: Connection, answer: Answer) = post { count(connection, answer) }

        override fun passed(connection: Connection, bytes: Int, fromSite: Boolean) {
            used.addAndGet(if (connection.twice) 2L * bytes else bytes.toLong())
            lastData = phone.now()
            if (fromSite) heard = lastData
        }

        override fun ended(connection: Connection, why: Throwable?) = post { over(connection, why) }
    }

    private fun over(connection: Connection, why: Throwable?) {
        when {
            pool.ended(connection) -> {
                if (why is Refused && why.code == 401) return refused()
                reached = false
                serverTrouble = why
                if (isVpn(why) || state == FAILED) fail(trouble())
            }
            // A site that Android did not let us to. Is that so for all of them?
            state != IDLE && connection.mobile === mobile && proven && (why.says("EPERM") || why.says("EACCES")) -> {
                doubt()
                prove()
            }
        }
    }

    /**
     * Without a signal, or when the data of the SIM is used up, Android keeps the mobile network, and no site can be had any more. Is it because of
     * the sites? Our own server can tell. But as long as another site says something all is well, and then the answer of the server may take too long.
     */
    private fun count(connection: Connection, answer: Answer) {
        if (answer == Answer.CONNECTED) missed = 0
        if (answer < Answer.NO_NAME || ++missed < 3) return
        val now = phone.now()
        if (state != READY || !proven || connection.mobile !== mobile || now - asked < 60 * second || now - heard < 5 * second) return
        missed = 0
        doubt()
        prove()
    }

    /** There is a newer number, and if somebody waits it comes here as well. Until then nothing is tried, but what is in use goes on. */
    private fun refused() {
        pool.use(null)
        say(IDLE)
    }

    // The mobile network

    /** Goes on with what it takes to have a mobile network that is proven. */
    private fun prove() {
        val mobile = mobile
        when {
            mobile != null && !isAllowed(mobile) -> {
                doubt() // also in what a question that is on its way will say
                pool.close()
                if (state != IDLE) fail(ShareTrouble.ROAMING)
            }
            state == IDLE || proven -> Unit
            mobile != null -> ask(mobile)
            phone.mobileOff() -> fail(ShareTrouble.NO_MOBILE)
            request == null -> request()
            else -> {
                if (state == FAILED) fail(ShareTrouble.NO_SIGNAL)
                if (phone.now() - requested >= 60 * second) request()
            }
        }
    }

    private fun isAllowed(mobile: Mobile) = !mobile.roaming || order?.roaming == true

    private fun request() {
        request?.close() // before the next one: Android lets an app have 100 of them
        requested = phone.now()
        val id = ++requests
        request = phone.mobile { post { if (id == requests) changed(it) } }
    }

    private fun changed(new: Mobile?) {
        val old = mobile
        sim = phone.sim()
        if (new !== old) {
            mobile = new
            doubt()
            if (new != null) address = ""
            if (old != null) pool.close { it.mobile === old }
        }
        if (new != null) prove() else if (state == READY) fail(trouble())
    }

    /** Also if a question is on its way: that one may have set out too early. */
    private fun ask(mobile: Mobile) {
        question?.close()
        val sockets = Sockets()
        question = sockets
        asked = phone.now()
        val server = Server(order!!.address, order!!.key, tls)
        shareThread("share whoami") {
            val answer = runCatching { server.whoami(mobile, 10 * second, 3 * second, sockets) }
            sockets.close()
            post { if (question === sockets) answered(answer) }
        }
    }

    private fun answered(answer: Result<String>) {
        question?.close()
        question = null
        val problem = answer.exceptionOrNull()
        mobileTrouble = problem
        when {
            problem == null -> {
                proven = true
                address = answer.getOrThrow()
                addressSim = mobile?.sim ?: sim // need not be the same: the network of one SIM can outlive the change to the other for a moment
                admit(mobile)
            }
            state == IDLE -> Unit
            problem is Refused && problem.code == 401 -> refused()
            isVpn(problem) || state == FAILED -> fail(trouble())
        }
    }

    /** What is known about the mobile network counts no more. */
    private fun doubt() {
        proven = false
        question?.close()
        question = null
        mobileTrouble = null
        if (gate.isDone) gate = CompletableFuture()
    }

    private fun admit(mobile: Mobile?) {
        if (!gate.complete(mobile)) gate = CompletableFuture.completedFuture(mobile)
    }

    private fun release() {
        if (clock == null) return
        clock?.cancel(false)
        clock = null
        requests++ // whatever the old one still says
        request?.close()
        request = null
        mobile = null
        doubt()
        admit(null)
    }

    // The state

    private val isAwake get() = state == STARTING || state == READY

    private fun ready() {
        good = phone.now()
        say(READY)
    }

    /** That is not the end: it goes on trying, see [tick] and [look]. */
    private fun fail(why: ShareTrouble) {
        if (state != FAILED) {
            proven = false
            pool.close { it.phase <= Phase.TAKEN }
            admit(null)
        }
        say(FAILED, why)
    }

    private fun isVpn(problem: Throwable?) = problem is NotBound && problem.says("EPERM")

    /** The word that says most. */
    private fun trouble(): ShareTrouble {
        val problem = mobileTrouble
        val mobile = mobile
        return when {
            isVpn(problem) || isVpn(serverTrouble) -> ShareTrouble.VPN
            mobile == null -> if (phone.mobileOff()) ShareTrouble.NO_MOBILE else ShareTrouble.NO_SIGNAL
            !isAllowed(mobile) -> ShareTrouble.ROAMING
            proven || problem is Refused -> ShareTrouble.NO_SERVER
            mobile.suspended -> ShareTrouble.NO_SIGNAL
            // The relay can be reached, only not this way. Or a VPN lets others bind to the network, but not through.
            reached || problem is NotBound || problem.says("EACCES") || problem.says("EPERM") -> ShareTrouble.BLOCKED
            else -> ShareTrouble.NO_SERVER
        }
    }

    private fun say(state: ShareState, why: ShareTrouble? = null) {
        if (state == this.state && why == this.why) return
        this.state = state
        this.why = why
        phone.stayAwake(isAwake)
        phone.log("$number ${state.word} ${why?.word.orEmpty()}".trim())
    }

    /** What is new about the state at once, the rest once a second. */
    private fun tell(all: Boolean) {
        val now = Report(number, state, why, if (addressSim == sim) address else "", sim, 0, pool.busy)
        val last = told
        val urgent = last == null || now.open != last.open || now.state != last.state || now.why != last.why
        if (!urgent && !(all && (now != last || used.get() > 0))) return
        told = now
        phone.report(now.copy(used = used.getAndSet(0)))
    }

    // The worker

    private fun post(task: () -> Unit): Unit = worker.execute(guarded(task))

    private fun later(ms: Long, task: () -> Unit): Future<*> = worker.schedule(guarded(task), ms, TimeUnit.MILLISECONDS)

    /** Nobody would hear of what is thrown here, and what is to come again would not. */
    private fun guarded(task: () -> Unit) = Runnable {
        for (step in listOf(task, ::look)) {
            try {
                step()
            } catch (e: Throwable) {
                phone.log("${e.javaClass.name} ${e.stackTrace.take(6).joinToString(" < ")}") // without the message, which can have a host in it
            }
        }
    }
}
