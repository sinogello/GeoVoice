package dev.smsrelay.share

import dev.smsrelay.eventually
import org.json.JSONObject
import org.junit.Assert.assertNotNull
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.net.ConnectException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.TimeUnit.SECONDS
import java.util.concurrent.atomic.AtomicLong
import javax.net.ServerSocketFactory
import kotlin.concurrent.thread

/** A network in which every address leads to this computer. Only 11.0.0.2 never answers, and 11.0.0.3 takes no connection. */
open class FakeWay : Way {
    /** What was done, in order. */
    val steps = CopyOnWriteArrayList<String>()

    /** How long each connection was waited for. */
    val waits = CopyOnWriteArrayList<Int>()
    val sockets = CopyOnWriteArrayList<Socket>()
    val datagrams = CopyOnWriteArrayList<DatagramSocket>()
    val names = ConcurrentHashMap(mapOf("localhost" to listOf("127.0.0.1"), "bridge.test" to listOf("127.0.0.1"), "site.example.com" to listOf("11.0.0.1")))

    // What else happens in each step. To throw something in there is to fail.
    @Volatile var onBind: () -> Unit = {}
    @Volatile var onFind: (String) -> Unit = {}
    @Volatile var onConnect: () -> Unit = {}
    @Volatile var onSend: () -> Unit = {}

    override fun socket(): Socket {
        steps += "bind"
        onBind()
        return FakeSocket().also(sockets::add)
    }

    override fun datagrams(): DatagramSocket {
        steps += "bind"
        onBind()
        return FakeDatagrams().also(datagrams::add)
    }

    override fun find(host: String): List<InetAddress> {
        steps += "find $host"
        onFind(host)
        val isAddress = host.none { it in 'g'..'z' } || ':' in host
        return (names[host] ?: listOf(host).takeIf { isAddress } ?: throw UnknownHostException(host)).map(InetAddress::getByName)
    }

    /** Whoever answers on this computer seems to do so from where the last datagram to that port was sent. */
    private inner class FakeDatagrams : DatagramSocket(0, InetAddress.getLoopbackAddress()) {
        private val addresses = ConcurrentHashMap<Int, InetAddress>()

        override fun send(packet: DatagramPacket) {
            steps += "send ${packet.address.hostAddress}"
            onSend()
            addresses[packet.port] = packet.address
            super.send(DatagramPacket(packet.data, packet.length, InetAddress.getLoopbackAddress(), packet.port))
        }

        override fun receive(packet: DatagramPacket) {
            super.receive(packet)
            addresses[packet.port]?.let { packet.address = it }
        }
    }

    private inner class FakeSocket : Socket() {
        private val closed = CountDownLatch(1)

        override fun connect(to: SocketAddress, ms: Int) {
            val address = (to as InetSocketAddress).address.hostAddress
            steps += "connect $address"
            waits += ms
            try {
                onConnect()
                if (address == "11.0.0.2") throw if (closed.await(ms.toLong(), MILLISECONDS)) SocketException("Socket closed") else SocketTimeoutException()
                if (address == "11.0.0.3") throw ConnectException("connect failed: ECONNREFUSED (Connection refused)")
                super.connect(InetSocketAddress(InetAddress.getLoopbackAddress(), to.port), ms)
            } catch (e: IOException) {
                close() // as Java does it
                throw e
            }
        }

        override fun close() {
            closed.countDown()
            super.close()
        }
    }
}

class FakeMobile(@Volatile override var sim: Int? = null) : FakeWay(), Mobile {
    @Volatile override var roaming = false
    @Volatile override var suspended = false
    @Volatile override var nat64: ByteArray? = null
    @Volatile var carries = true

    override fun carries(socket: Socket): Boolean {
        steps += "compare"
        return carries
    }

    override fun carries(address: InetAddress): Boolean {
        steps += "compare ${address.hostAddress}"
        return carries
    }
}

/** The phone around the engine. */
class FakePhone : Phone {
    class Request(val changed: (Mobile?) -> Unit) : AutoCloseable {
        @Volatile var closed = false
        override fun close() { closed = true }
    }

    val requests = CopyOnWriteArrayList<Request>()
    val log = CopyOnWriteArrayList<String>()

    /** Each change of the state, like `1 failed vpn`. */
    val states = CopyOnWriteArrayList<String>()
    @Volatile var last: Report? = null
    val reports = AtomicLong()
    val used = AtomicLong()

    /** What Android gives to whoever asks for the mobile network, and what else happens then. */
    @Volatile var mobile: FakeMobile? = null
    @Volatile var onRequest: () -> Unit = {}
    @Volatile var off = false
    @Volatile var sim = 3
    @Volatile var awake = false
    val awakes = AtomicLong()
    @Volatile private var ahead = 0L

    override fun now() = System.nanoTime() / 1_000_000 + ahead
    override fun mobileOff() = off
    override fun mobile(changed: (Mobile?) -> Unit): AutoCloseable {
        onRequest()
        mobile?.let(changed)
        return Request(changed).also(requests::add)
    }
    override fun sim() = sim
    override fun stayAwake(on: Boolean) {
        awake = on
        if (on) awakes += 1
    }
    override fun log(text: String) { log += text }
    override fun report(report: Report) {
        val state = "${report.open} ${report.state.word} ${report.why?.word.orEmpty()}".trim()
        if (states.lastOrNull() != state) states += state
        used += report.used
        reports += 1
        last = report
    }

    private operator fun AtomicLong.plusAssign(more: Long) { addAndGet(more) }

    /** Android has something new to say about the mobile network. */
    fun give(new: FakeMobile?) {
        mobile = new
        requests.filter { !it.closed }.forEach { it.changed(new) }
    }

    fun advance(ms: Long) { ahead += ms }

    /** All its states so far. */
    fun was(vararg expected: String) = eventually(expected.toList()) { states.toList() }
}

/** The server with the relay behind it, as the phone sees them. What they answer is for the test to say: null is no answer at all. */
class FakeRelay(factory: ServerSocketFactory = ServerSocketFactory.getDefault()) : Closeable {
    class Request(val path: String, val fields: Map<String, String>) {
        val at = System.nanoTime() / 1_000_000
        val session get() = fields["share-session"]
    }

    /** A connection for a site. */
    class Line(val request: Request, val socket: Socket) {
        private val input = DataInputStream(socket.getInputStream())

        fun send(bytes: ByteArray) = socket.getOutputStream().write(bytes)
        fun order(text: String) = text.toByteArray().let { send(byteArrayOf((it.size shr 8).toByte(), it.size.toByte()) + it) }
        fun order(port: Int, host: String = "site.example.com", more: Int = 0) =
            order(JSONObject().put("host", host).put("port", port).put("more", more).toString())

        /** -1: it is over. */
        fun byte() = try { input.read() } catch (_: SocketException) { -1 }
        fun text(size: Int) = String(ByteArray(size).also(input::readFully))
        fun rest() = try { String(input.readBytes()) } catch (_: SocketException) { "" }
    }

    @Volatile var phone: (Request) -> String? = { UPGRADE }
    @Volatile var whoami: (Request) -> String? = { http(200, "198.51.100.7") }
    val requests = CopyOnWriteArrayList<Request>()
    val sessions get() = requests.mapNotNull { it.session }
    private val lines = LinkedBlockingQueue<Line>()
    private val sockets = CopyOnWriteArrayList<Socket>()
    private val server = factory.createServerSocket(0, 300, InetAddress.getLoopbackAddress())
    val port = server.localPort
    val address = "http://localhost:$port"

    init {
        thread(name = "relay") {
            while (true) {
                val socket = try { server.accept() } catch (_: IOException) { break }
                sockets += socket
                thread(name = "relay connection") { runCatching { serve(socket) }.onFailure { socket.close() } }
            }
        }
    }

    private fun serve(socket: Socket) {
        socket.soTimeout = 5_000
        socket.tcpNoDelay = true
        val input = socket.getInputStream()
        val text = StringBuilder()
        while (!text.endsWith("\r\n\r\n")) text.append(input.read().also { if (it == -1) throw IOException() }.toChar())
        val head = text.trim().lines()
        val request = Request(head[0], head.drop(1).associate { it.substringBefore(": ").lowercase() to it.substringAfter(": ") })
        requests += request
        val answer = (if ("whoami" in head[0]) whoami else phone)(request) ?: return
        socket.getOutputStream().write(answer.toByteArray())
        if (answer.startsWith("HTTP/1.1 101") && "\r\n\r\n" in answer) lines += Line(request, socket) else socket.close()
    }

    /** The next free connection of the phone. */
    fun line(): Line = lines.poll(5, SECONDS).also { assertNotNull("no free connection", it) }!!
    fun lines(count: Int) = List(count) { line() }

    /** Those that are there in the end, when no more come. */
    fun all(ms: Long = 100) = generateSequence { lines.poll(ms, MILLISECONDS) }.toList()

    /** As after a restart: all that it had is gone. */
    fun hangUp() {
        sockets.forEach { it.close() }
        sockets.clear()
        lines.clear()
    }

    override fun close() {
        server.close()
        hangUp()
    }

    companion object {
        const val UPGRADE = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: geovoice-share\r\n\r\n"
        fun http(code: Int, text: String = "") = "HTTP/1.1 $code Some Words\r\nContent-Length: ${text.length}\r\n\r\n$text"
    }
}
