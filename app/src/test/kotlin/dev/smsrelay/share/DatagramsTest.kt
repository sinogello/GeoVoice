package dev.smsrelay.share

import dev.smsrelay.eventually
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.Timeout
import java.io.DataInputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch

/** UDP, from the order of the relay to the sites and back. */
class DatagramsTest {
    private val relay = FakeRelay()
    private val phone = FakePhone()
    private val mobile = FakeMobile()
    private val site = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 2_000 }
    private val engine = Engine(phone, SECOND)

    @get:Rule
    val limit: Timeout = Timeout.seconds(20)

    @After
    fun end() {
        engine.close()
        eventually(emptyList<String>()) { Thread.getAllStackTraces().keys.filter { it.isAlive }.map { it.name }.filter { it.startsWith("share") } }
        assertTrue("all is closed", mobile.datagrams.all(DatagramSocket::isClosed) && mobile.sockets.all(Socket::isClosed))
        relay.close()
        site.close()
        for (line in phone.log) for (secret in listOf("example", "127.", "11.")) assertTrue(line, secret !in line)
    }

    /** A connection that carries UDP, and nothing has been sent over it yet. */
    private fun ready(): FakeRelay.Line {
        phone.mobile = mobile
        engine.order(Order(relay.address, KEY, 1, 0, null, false, false), FakeWay())
        phone.was("1 starting", "1 ready")
        mobile.steps.clear()
        return relay.line().also(::begin)
    }

    private fun begin(line: FakeRelay.Line) {
        line.order("""{"udp":true,"more":0}""")
        assertEquals(1, line.byte())
        assertEquals(0, line.byte())
    }

    private fun address(text: String) = if (text.any { it in 'g'..'z' }) byteArrayOf(3, text.length.toByte()) + text.toByteArray() else
        InetAddress.getByName(text).address.let { byteArrayOf(if (it.size == 4) 1 else 4) + it }

    private fun short(number: Int) = byteArrayOf((number shr 8).toByte(), number.toByte())
    private fun frame(host: String, data: ByteArray, port: Int = site.localPort) = address(host) + short(port) + short(data.size) + short(0x0d0a) + data
    private fun FakeRelay.Line.say(host: String, text: String, port: Int = site.localPort) = send(frame(host, text.toByteArray(), port))

    /** What has come to the site, and from which port. */
    private fun heard(): DatagramPacket = DatagramPacket(ByteArray(70_000), 70_000).also(site::receive)
    private val DatagramPacket.text get() = String(data, 0, length)
    private fun answer(to: DatagramPacket, data: ByteArray, from: DatagramSocket = site) = from.send(DatagramPacket(data, data.size, to.socketAddress))
    private fun FakeRelay.Line.hears(host: String, text: String, port: Int = site.localPort) = hears(frame(host, text.toByteArray(), port))
    private fun FakeRelay.Line.hears(frame: ByteArray) = assertArrayEquals(frame, ByteArray(frame.size).also(DataInputStream(socket.getInputStream())::readFully))

    private fun nothing() {
        site.soTimeout = 100
        try {
            throw AssertionError("it has sent ${heard().text}")
        } catch (_: SocketTimeoutException) {
            site.soTimeout = 2_000
        }
    }

    @Test
    fun `datagrams go to many sites from one port, and the answers come back`() {
        val line = ready()
        line.say("11.0.0.1", "one")
        val one = heard()
        assertEquals("one", one.text)
        answer(one, "1".toByteArray())
        line.hears("11.0.0.1", "1")
        line.say("2000:1::9", "two")
        assertEquals(one.port, heard().port)
        answer(one, ByteArray(0))
        line.hears("2000:1::9", "")
        line.say("site.example.com", "three")
        assertEquals("three", heard().text)
        answer(one, "3".toByteArray())
        line.hears("11.0.0.1", "3") // from the address, as the client has no other way to know it
        line.say("11.0.0.1", "")
        assertEquals("", heard().text)
        assertEquals(
            listOf(
                "bind", "compare 11.0.0.1", "send 11.0.0.1", "compare 2000:1:0:0:0:0:0:9", "send 2000:1:0:0:0:0:0:9",
                "bind", "find site.example.com", "send 11.0.0.1", "send 11.0.0.1",
            ),
            mobile.steps.toList(),
        )
        eventually(11L + 3 + 11 + 1 + 23 + 3 + 23 + 7 + 16 + 5 + 11 + 1 + 11) { phone.used.get() }
        assertEquals(1, phone.last!!.busy)
    }

    @Test
    fun `a name is looked up once, one that is not found again and again`() {
        val line = ready()
        repeat(3) { line.say("site.example.com", "$it") }
        repeat(3) { assertEquals("$it", heard().text) }
        line.say("late.example.com", "lost")
        eventually("find late.example.com") { mobile.steps.last() }
        mobile.onFind = { throw SocketTimeoutException() }
        line.say("other.example.com", "lost too")
        nothing()
        mobile.onFind = {}
        mobile.names["late.example.com"] = listOf("10.0.0.1", "11.0.0.4")
        line.say("late.example.com", "found")
        assertEquals("found", heard().text)
        assertEquals(listOf("site", "late", "other", "late"), mobile.steps.filter { it.startsWith("find") }.map { it.removePrefix("find ").substringBefore('.') })
        assertEquals("send 11.0.0.4", mobile.steps.last())
    }

    /** From now on nothing is found until this is counted down. */
    private fun holdLookups(which: String) = CountDownLatch(1).also { mobile.onFind = { name -> if (which in name) it.await() } }

    @Test
    fun `while a name is looked up everything else goes on, and what is for it waits`() {
        val line = ready()
        mobile.names["slow.example.com"] = listOf("11.0.0.7")
        val found = holdLookups("slow")
        line.say("slow.example.com", "1")
        line.say("11.0.0.1", "at once")
        assertEquals("at once", heard().text)
        line.say("slow.example.com", "2")
        line.say("site.example.com", "another name")
        assertEquals("another name", heard().text)
        nothing()
        found.countDown()
        assertEquals(listOf("1", "2"), List(2) { heard().text })
        line.say("slow.example.com", "3")
        assertEquals("3", heard().text)
        assertEquals(1, mobile.steps.count { it == "find slow.example.com" })
    }

    @Test
    fun `not more than 64 KB wait for a lookup`() {
        val line = ready()
        for ((size, fit) in listOf(1 to 64, 9000 to 8)) { // each counts for 1 KB at least
            val name = "site$size.example.com"
            mobile.names[name] = listOf("11.0.0.1")
            val found = holdLookups(name)
            repeat(fit + 5) { i -> line.send(frame(name, ByteArray(size) { i.toByte() })) }
            line.say("11.0.0.1", "at once")
            assertEquals("at once", heard().text)
            found.countDown()
            repeat(fit) { i -> assertArrayEquals(ByteArray(size) { i.toByte() }, heard().run { data.copyOf(length) }) }
            nothing()
            line.say(name, "now")
            assertEquals("now", heard().text)
        }
    }

    @Test
    fun `a client that goes while a name is looked up is not waited for`() {
        val line = ready()
        val found = holdLookups("site")
        line.say("site.example.com", "too late")
        eventually("find site.example.com") { mobile.steps.last() }
        eventually(1) { phone.last!!.busy }
        line.socket.close()
        eventually(0) { phone.last!!.busy }
        found.countDown()
        nothing()
    }

    @Test
    fun `a site that has a name is still heard after a thousand others`() {
        val line = ready()
        line.say("site.example.com", "hello")
        heard()
        DatagramSocket(0, InetAddress.getLoopbackAddress()).use { others ->
            repeat(1000) { line.say("11.1.${it / 250}.${it % 250}", "", others.localPort) }
            while (mobile.steps.last() != "send 11.1.3.249") Thread.sleep(5) // each of them takes a moment, and on a slow computer that adds up
            line.say("site.example.com", "are you still there?")
            answer(heard(), "yes".toByteArray())
            line.hears("11.0.0.1", "yes")
        }
    }

    @Test
    fun `if the network is gone no name is looked up`() {
        val line = ready()
        mobile.onBind = { throw SocketException("no such network") }
        line.say("site.example.com", "lost")
        assertEquals(-1, line.byte())
        assertEquals(listOf("bind", "bind"), mobile.steps.toList())
    }

    @Test
    fun `nothing goes where it must not, and the rest goes on`() {
        val line = ready()
        mobile.names["inside.example.com"] = listOf("192.168.1.1", "127.0.0.1")
        for (host in listOf("192.168.1.1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255", "fe80::1", "::ffff:10.0.0.1", "inside.example.com", "localhost")) line.say(host, host)
        line.say("11.0.0.1", "no mail", 25)
        line.say("11.0.0.1", "no port", 0)
        line.say("11.0.0.1", "good")
        assertEquals("good", heard().text)
        nothing()
        assertEquals(listOf("send 11.0.0.1"), mobile.steps.filter { it.startsWith("send") })
    }

    @Test
    fun `nothing goes over another network`() {
        val line = ready()
        mobile.carries = false
        line.say("11.0.0.1", "lost")
        nothing()
        mobile.carries = true // as for an IPv6 address when that has come a little later
        line.say("11.0.0.1", "good")
        assertEquals("good", heard().text)
    }

    @Test
    fun `nobody is heard who has not been spoken to`() {
        val line = ready()
        line.say("11.0.0.1", "hello")
        val hello = heard()
        DatagramSocket(0, InetAddress.getLoopbackAddress()).use { answer(hello, "I am in your Wi-Fi".toByteArray(), it) }
        answer(hello, "welcome".toByteArray())
        line.hears("11.0.0.1", "welcome")
    }

    @Test
    fun `small pieces, and large datagrams`() {
        val line = ready()
        line.socket.tcpNoDelay = true
        for (byte in frame("11.0.0.1", "slow".toByteArray())) line.send(byteArrayOf(byte))
        val slow = heard()
        assertEquals("slow", slow.text)
        for (size in listOf(8192, 9000)) { // a Mac sends no larger ones
            line.send(frame("11.0.0.1", ByteArray(size) { it.toByte() }))
            assertArrayEquals(ByteArray(size) { it.toByte() }, heard().run { data.copyOf(length) })
        }
        answer(slow, ByteArray(8193))
        answer(slow, ByteArray(8192) { it.toByte() })
        line.hears(frame("11.0.0.1", ByteArray(8192) { it.toByte() })) // the one before would have ended the connection in Clash
    }

    @Test
    fun `when the client is gone it is over, and so it is after nonsense`() {
        for (end in listOf<(FakeRelay.Line) -> Unit>({ it.socket.shutdownOutput() }, { it.socket.close() }, { it.send(byteArrayOf(2)) }, { it.send(address("11.0.0.1") + ByteArray(6)) })) {
            val line = if (phone.last == null) ready() else relay.line().also(::begin)
            line.say("11.0.0.1", "hello")
            val hello = heard()
            end(line)
            eventually(true) { mobile.datagrams.all(DatagramSocket::isClosed) }
            eventually(0) { phone.last!!.busy }
            answer(hello, "too late".toByteArray())
            if (!line.socket.isClosed) assertEquals("", line.rest())
        }
    }

    @Test
    fun `when the mobile network is gone it is over at once`() {
        val line = ready()
        line.say("11.0.0.1", "hello")
        heard()
        phone.give(null)
        assertEquals(-1, line.byte())
        eventually(0) { phone.last!!.busy }
    }

    @Test
    fun `without a mobile network there is none`() {
        phone.mobile = mobile
        engine.order(Order(relay.address, KEY, 1, 0, null, false, false), FakeWay())
        phone.was("1 starting", "1 ready")
        mobile.onBind = { throw SocketException("no such network") }
        val line = relay.line()
        line.order("""{"udp":true}""")
        assertEquals(1, line.byte())
        assertEquals(Answer.NO_MOBILE.ordinal, line.byte())
        assertEquals(-1, line.byte())
    }

    @Test
    fun `a datagram that cannot be sent is lost, but if Android lets nothing through the network is asked`() {
        var line = ready()
        mobile.onSend = { throw SocketException("sendto failed: ENETUNREACH (Network is unreachable)") }
        line.say("11.0.0.1", "lost")
        nothing()
        mobile.onSend = {}
        line.say("11.0.0.1", "good")
        assertEquals("good", heard().text)
        val refused = SocketException("sendto failed: EPERM (Operation not permitted)")
        val ways = listOf(
            { mobile.onSend = { mobile.onSend = {}; throw refused } },
            { mobile.onBind = { mobile.onBind = {}; throw refused } },
            { mobile.onFind = { mobile.onFind = {}; throw SecurityException(refused) } },
        )
        for (refuse in ways) {
            val before = relay.requests.count { "whoami" in it.path }
            refuse()
            line.say("site.example.com", "lost")
            assertEquals(-1, line.byte())
            eventually(before + 1) { relay.requests.count { "whoami" in it.path } }
            line = relay.line().also(::begin)
        }
    }

    @Test
    fun `that there is UDP does not say that the mobile network is fine`() {
        val line = ready()
        phone.advance(60 * SECOND) // since it has asked last
        repeat(3) {
            relay.line().run {
                order(site.localPort, "nobody.example.com")
                assertEquals(1, byte())
                assertEquals(Answer.NO_NAME.ordinal, byte())
            }
            begin(relay.line())
        }
        eventually(2) { relay.requests.count { "whoami" in it.path } }
        line.socket.close()
    }

    private companion object {
        const val SECOND = 50L
        const val KEY = "key"
    }
}
