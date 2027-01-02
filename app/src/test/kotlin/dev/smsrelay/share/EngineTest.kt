package dev.smsrelay.share

import dev.smsrelay.eventually
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.Timeout
import java.io.IOException
import java.net.ConnectException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.UnknownHostException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class EngineTest {
    private val relay = FakeRelay()
    private val phone = FakePhone()
    private val wifi = FakeWay()
    private val mobile = FakeMobile()
    private val site = ServerSocket(0, 300, InetAddress.getLoopbackAddress())
    private var engine = Engine(phone, SECOND)
    private val never = CountDownLatch(1) // for what hangs until the test is over

    @get:Rule
    val limit: Timeout = Timeout.seconds(20)

    @After
    fun end() {
        never.countDown()
        engine.close()
        eventually(emptyList<String>()) { threads() }
        assertTrue("all is closed", (wifi.sockets + mobile.sockets).all(Socket::isClosed))
        assertTrue(phone.requests.all { it.closed })
        assertFalse(phone.awake)
        relay.close()
        site.close()
        for (line in phone.log) for (secret in listOf(KEY, "localhost", "example", "127.", "11.", "198.")) assertFalse(line, secret in line)
    }

    private fun threads() = Thread.getAllStackTraces().keys.filter { it.isAlive }.map { it.name }.filter { it.startsWith("share") }

    private fun order(
        number: Long = 1, count: Int = 0, server: Way? = wifi, overMobile: Boolean = false, roaming: Boolean = false, key: String = KEY,
    ) = engine.order(Order(relay.address, key, number, count, null, overMobile, roaming), server)

    /** Has it ready, and returns its 8 free connections. */
    private fun ready(overMobile: Boolean = false): List<FakeRelay.Line> {
        phone.mobile = mobile
        order(overMobile = overMobile)
        phone.was("1 starting", "1 ready")
        return relay.lines(8)
    }

    /** Has the relay send a site there, and returns the other end of it. */
    private fun FakeRelay.Line.visit(host: String = "site.example.com", more: Int = 0): Socket {
        order(site.localPort, host, more)
        assertEquals(1, byte())
        assertEquals(0, byte())
        return site.accept().apply { soTimeout = 5_000 }
    }

    /** So much time goes by, and the engine has seen it. */
    private fun pass(seconds: Long) {
        phone.advance(seconds * SECOND)
        Thread.sleep(2 * SECOND)
    }

    /** A site that cannot be had, because the mobile network knows no name any more or for another reason. */
    private fun FakeRelay.Line.miss(answer: Answer = Answer.NO_NAME, host: String = "nobody.example.com") {
        order(site.localPort, host)
        assertEquals(1, byte())
        assertEquals(answer.ordinal, byte())
    }

    private fun asked() = relay.requests.count { "whoami" in it.path }

    private fun Socket.say(text: String) = getOutputStream().write(text.toByteArray())
    private fun Socket.text(size: Int) = String(ByteArray(size) { getInputStream().read().toByte() })
    private fun seconds(task: () -> Unit) = System.nanoTime().let { start -> task(); (System.nanoTime() - start) / 1e6 / SECOND }

    // From the order to ready

    @Test
    fun `it is ready when the mobile network is proven and a connection is free`() {
        order()
        relay.lines(8)
        phone.was("1 starting")
        assertTrue(phone.awake)
        assertTrue(mobile.steps.isEmpty())
        phone.give(mobile)
        phone.was("1 starting", "1 ready")
        assertEquals(Report(1, ShareState.READY, null, "198.51.100.7", 3, 0, 0), phone.last)
        assertEquals(listOf("bind", "find localhost", "connect 127.0.0.1"), mobile.steps)
        assertEquals(List(8) { "1.0" }, relay.sessions)
        assertEquals("no more than that", 0, relay.all().size)
        assertTrue(phone.awake)
    }

    @Test
    fun `it keeps the phone awake, and says so again and again`() {
        ready()
        val before = phone.awakes.get()
        val took = seconds { eventually(before + 2) { phone.awakes.get() } }
        assertTrue("$took", took in 10.0..25.0)
        engine.stop()
        phone.was("1 starting", "1 ready", "1 idle")
        assertFalse(phone.awake)
    }

    @Test
    fun `without a free connection it is not ready`() {
        phone.mobile = mobile
        relay.phone = { FakeRelay.UPGRADE.takeIf { relay.sessions.size > 16 } } // the first 8 never hear anything, and the next 8 neither
        order()
        eventually(1) { relay.requests.count { "whoami" in it.path } }
        phone.was("1 starting", "1 failed no_server")
        phone.was("1 starting", "1 failed no_server", "1 ready")
        eventually(24) { relay.sessions.size }
    }

    @Test
    fun `it asks for its address again until something gets through`() {
        var asked = 0
        relay.whoami = { if (++asked < 4) throw IOException() else FakeRelay.http(200, "198.51.100.7") }
        phone.mobile = mobile
        val took = seconds {
            order()
            phone.was("1 starting", "1 ready")
        }
        assertTrue("$took", took in 1.9..8.0)
    }

    @Test
    fun `it asks at once when something is new about the network`() {
        val asked = CountDownLatch(1)
        relay.whoami = { if (asked.count > 0) null.also { asked.countDown() } else FakeRelay.http(200, "198.51.100.7") }
        phone.mobile = mobile
        order()
        asked.await()
        phone.give(mobile)
        phone.was("1 starting", "1 ready")
        assertEquals(2, relay.requests.count { "whoami" in it.path })
    }

    // Sites

    @Test
    fun `a site, and a new connection in its place`() {
        val line = ready().first()
        val far = line.visit()
        line.send("hello".toByteArray())
        assertEquals("hello", far.text(5))
        far.say("welcome")
        assertEquals("welcome", line.text(7))
        relay.line()
        eventually(1) { phone.last!!.busy }
        eventually(12L) { phone.used.get() }
        far.say("bye")
        far.close()
        assertEquals("bye", line.rest())
        line.socket.close()
        eventually(0) { phone.last!!.busy }
        assertEquals(15L, phone.used.get())
        assertEquals(0, relay.all().size)
        assertEquals(listOf("bind", "find site.example.com", "connect 11.0.0.1", "compare"), mobile.steps.drop(3))
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `what goes over the SIM twice counts twice`() {
        val line = ready(overMobile = true).first()
        val far = line.visit()
        far.say("welcome")
        line.send("hello".toByteArray())
        assertEquals("hello", far.text(5))
        assertEquals("welcome", line.text(7))
        eventually(24L) { phone.used.get() }
        assertTrue(relay.requests.filter { it.session != null }.all { it.fields["share-via"] == "mobile" })
    }

    @Test
    fun `a site that speaks first is heard after the result`() {
        val lines = ready()
        val server = thread { repeat(5) { site.accept().apply { say("220 ready\r\n") } } }
        for (line in lines.take(5)) {
            line.order(site.localPort)
            assertEquals(1, line.byte())
            assertEquals(0, line.byte())
            assertEquals("220 ready\r\n", line.text(11))
        }
        server.join()
    }

    @Test
    fun `when the site is over all that it has said arrives first`() {
        val line = ready().first()
        val far = line.visit()
        val much = "x".repeat(3_000_000)
        thread {
            far.say(much)
            far.shutdownOutput()
            far.getInputStream().readBytes()
            far.close()
        }
        // The client goes on talking. That must not cut off what is still on its way to it.
        val talks = thread { runCatching { repeat(200) { line.send("still talking".toByteArray()); Thread.sleep(1) } } }
        Thread.sleep(SECOND)
        assertEquals(much.length, line.rest().length)
        talks.join()
        line.socket.close()
        eventually(0) { phone.last!!.busy }
    }

    @Test
    fun `when the relay is over the site hears all that was said before`() {
        val line = ready().first()
        val far = line.visit()
        val much = "x".repeat(3_000_000)
        thread {
            line.send(much.toByteArray())
            line.socket.close()
        }
        assertEquals(much.length, far.getInputStream().readBytes().size)
        far.close()
        eventually(0) { phone.last!!.busy }
    }

    @Test
    fun `nothing is fetched for a client that is gone`() {
        val line = ready().first()
        val far = line.visit()
        val talks = thread { runCatching { while (true) far.say("x".repeat(10_000)) } }
        line.text(100_000)
        line.socket.close()
        assertTrue(seconds { talks.join() } < 10)
        eventually(0) { phone.last!!.busy }
    }

    @Test
    fun `one that is over on one side only is closed after a while`() {
        val lines = ready()
        val far = lines[0].visit()
        lines[0].socket.shutdownOutput()
        assertEquals(-1, far.getInputStream().read())
        val other = lines[1].visit()
        other.shutdownOutput()
        assertEquals(-1, lines[1].byte())
        eventually(2) { phone.last!!.busy }
        phone.advance(30 * SECOND)
        eventually(0) { phone.last!!.busy }
        assertEquals(-1, lines[0].byte())
    }

    @Test
    fun `the answers for what cannot be had`() {
        val lines = ready()
        fun says(line: FakeRelay.Line, host: String, port: Int, answer: Answer) {
            line.order(port, host)
            assertEquals(1, line.byte())
            assertEquals(answer.ordinal, line.byte())
            assertEquals("the phone closes it", -1, line.byte())
        }
        says(lines[0], "192.168.1.1", 80, Answer.REFUSED)
        says(lines[1], "site.example.com", 25, Answer.REFUSED)
        says(lines[2], "nobody.example.com", 80, Answer.NO_NAME)
        says(lines[3], "11.0.0.3", 443, Answer.NO_SITE)
        mobile.carries = false
        says(lines[4], "site.example.com", site.localPort, Answer.NO_MOBILE)
        assertEquals(listOf(0, 1, 2, 3, 4, 5), Answer.entries.map { it.ordinal })
        assertEquals(listOf("CONNECTED", "NO_MOBILE", "REFUSED", "NO_NAME", "NO_SITE", "SLOW"), Answer.entries.map { it.name })
        relay.lines(5)
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `a name that takes forever and a site that never answers are slow after 10 s`() {
        val lines = ready()
        mobile.onFind = { if (it == "forever.example.com") never.await() }
        mobile.names["forever.example.com"] = listOf("11.0.0.1")
        lines[0].order(site.localPort, "forever.example.com")
        lines[1].order(site.localPort, "11.0.0.2")
        val took = seconds {
            for (line in lines.take(2)) {
                assertEquals(1, line.byte())
                assertEquals(Answer.SLOW.ordinal, line.byte())
                assertEquals(-1, line.byte())
            }
        }
        assertTrue("$took", took in 8.9..12.0)
        eventually(0) { phone.last!!.busy }
        never.countDown()
        eventually(0) { threads().count { it != "share" } - 8 }
        assertEquals("nothing is connected so late", listOf("connect 11.0.0.2"), mobile.steps.drop(3).filter { it.startsWith("connect") })
        lines[2].visit()
    }

    @Test
    fun `as many free ones as are asked for`() {
        val lines = ready()
        lines[0].visit(more = 5)
        assertEquals(6, relay.all().size) // 7 were left, and 8 + 5 are wanted
        lines[1].visit(more = 1_000)
        assertEquals(20, relay.all().size)
        lines[2].visit(more = 0)
        lines[3].visit(more = -5)
        assertTrue(relay.all().size <= 2) // none, but for each it can have begun with one before it has heard that
        lines[4].visit()
        assertEquals(0, relay.all().size)
    }

    @Test
    fun `free ones do not get old, they go one at a time, and there is always a new one`() {
        val lines = ready()
        val far = lines[0].visit()
        val old = lines.drop(1) + relay.line()
        pass(8)
        assertEquals("not yet", 0, relay.all().size)
        repeat(3) {
            pass(15)
            assertEquals("one beside the others", 1, relay.all().size)
        }
        phone.advance(60 * SECOND)
        val took = seconds { for (line in old) assertEquals(-1, line.byte()) }
        assertTrue("$took", took in 6.0..16.0)
        relay.lines(5)
        assertEquals("8 with the three from before", 0, relay.all().size)
        far.say("x")
        assertEquals("one in use stays", "x", lines[0].text(1))
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `200 sites at once`() {
        engine = Engine(phone, 10 * SECOND) // so many threads take their time
        val first = ready()
        val sites = 200
        val server = thread {
            repeat(sites) {
                val far = site.accept()
                thread { far.getInputStream().copyTo(far.getOutputStream()); far.close() }
            }
        }
        val good = CopyOnWriteArrayList<Int>()
        val clients = (0 until sites).map { i ->
            val line = first.getOrNull(i) ?: relay.line()
            line.order(site.localPort, more = sites - i - 1)
            thread {
                assertEquals(1, line.byte())
                assertEquals(0, line.byte())
                val text = "$i ".repeat(5_000)
                thread { line.send(text.toByteArray()) }
                assertEquals(text, line.text(text.length))
                good += i
            } to line
        }
        clients.forEach { it.first.join() }
        assertEquals(sites, good.size)
        eventually(sites) { phone.last!!.busy }
        assertTrue("${threads().size}", threads().size in 2 * sites + 1..2 * sites + 1 + 32)
        clients.forEach { it.second.socket.close() }
        server.join()
        eventually(0) { phone.last!!.busy }
        assertEquals(2L * (0 until sites).sumOf { "$it ".length * 5_000 }, phone.used.get())
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `nonsense from the relay`() {
        val lines = ready()
        lines[0].order("{")
        lines[1].order("")
        lines[2].order("""{"host":"site.example.com"}""")
        lines[3].order("""{"host":"site.example.com","port":"many"}""")
        lines[4].send(byteArrayOf(-1, -1, 1))
        lines[4].socket.shutdownOutput()
        for (line in lines.take(5)) assertEquals("without a 1", -1, line.byte())
        relay.lines(5)
        lines[5].visit()
        phone.was("1 starting", "1 ready")
    }

    // While it is starting

    @Test
    fun `a site that comes early waits for the mobile network`() {
        order()
        val lines = relay.lines(8)
        lines[0].order(site.localPort)
        assertEquals("right away", 1, lines[0].byte())
        lines[0].send("early".toByteArray())
        eventually(1) { phone.last!!.busy }
        phone.give(mobile)
        assertEquals(0, lines[0].byte())
        val far = site.accept()
        assertEquals("early", far.text(5))
        far.say("hello")
        assertEquals("hello", lines[0].text(5))
    }

    @Test
    fun `when it fails those that wait get no_mobile, and the free ones are closed`() {
        order()
        val lines = relay.lines(8)
        lines[0].order(site.localPort)
        assertEquals(1, lines[0].byte())
        val took = seconds { phone.was("1 starting", "1 failed no_signal") }
        assertTrue("$took", took in 8.0..12.0)
        assertEquals(Answer.NO_MOBILE.ordinal, lines[0].byte())
        for (line in lines) assertEquals(-1, line.byte())
        assertFalse(phone.awake)
        assertEquals("one in the place of the first, and then none", 1, relay.all(3 * SECOND).size)
    }

    // What can be wrong

    @Test
    fun `mobile data is off`() {
        phone.off = true
        order()
        phone.was("1 failed no_mobile")
        assertEquals(0, phone.requests.size)
        assertEquals(0, relay.requests.size)
        phone.mobile = mobile
        phone.off = false
        phone.was("1 failed no_mobile", "1 ready")
    }

    @Test
    fun `no mobile network comes`() {
        order()
        phone.was("1 starting", "1 failed no_signal")
        assertFalse("it still waits for one", phone.requests.single().closed)
        phone.advance(60 * SECOND)
        eventually(2) { phone.requests.size }
        assertTrue(phone.requests[0].closed)
        phone.requests[0].changed(mobile) // a late word from the one that is closed
        phone.off = true
        phone.was("1 starting", "1 failed no_signal", "1 failed no_mobile")
        phone.off = false
        phone.give(mobile)
        phone.was("1 starting", "1 failed no_signal", "1 failed no_mobile", "1 ready")
        assertTrue(phone.awake)
    }

    @Test
    fun `Android throws something at it`() {
        phone.onRequest = { throw SecurityException("about $KEY") }
        order()
        phone.was("1 starting", "1 failed no_signal")
        phone.mobile = mobile
        phone.onRequest = {}
        phone.was("1 starting", "1 failed no_signal", "1 ready")
        assertTrue(phone.log.any { "SecurityException" in it })
    }

    @Test
    fun `it roams`() {
        mobile.roaming = true
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 failed roaming")
        assertTrue("not even asked", mobile.steps.isEmpty())
        order(roaming = true)
        phone.was("1 starting", "1 failed roaming", "1 ready")
        val line = relay.all().last()
        val far = line.visit()
        order(roaming = false)
        phone.was("1 starting", "1 failed roaming", "1 ready", "1 failed roaming")
        assertEquals(-1, far.getInputStream().read())
        assertEquals(-1, line.byte())
        mobile.roaming = false
        phone.give(mobile)
        phone.was("1 starting", "1 failed roaming", "1 ready", "1 failed roaming", "1 ready")
    }

    @Test
    fun `it begins to roam while a question is on its way`() {
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        relay.whoami = {
            asked.countDown()
            answer.await()
            FakeRelay.http(200, "198.51.100.7")
        }
        phone.mobile = mobile
        order()
        asked.await()
        mobile.roaming = true
        phone.give(mobile)
        phone.was("1 starting", "1 failed roaming")
        answer.countDown()
        Thread.sleep(3 * SECOND)
        phone.was("1 starting", "1 failed roaming")
    }

    @Test
    fun `it begins to roam while the server cannot be reached`() {
        relay.phone = { FakeRelay.http(503) }
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 failed no_server")
        eventually(2) { asked() } // so there is nothing wrong with the mobile network
        mobile.roaming = true
        phone.give(mobile)
        phone.was("1 starting", "1 failed no_server", "1 failed roaming")
        val before = relay.sessions.size
        relay.phone = { FakeRelay.UPGRADE }
        Thread.sleep(12 * SECOND)
        phone.was("1 starting", "1 failed no_server", "1 failed roaming")
        assertEquals(before, relay.sessions.size)
    }

    @Test
    fun `a VPN lets nobody past it`() {
        mobile.onBind = { throw SocketException(EPERM) }
        phone.mobile = mobile
        val took = seconds {
            order()
            phone.was("1 starting", "1 failed vpn")
        }
        assertTrue("at once: $took", took < 5)
        assertEquals("bind", mobile.steps.distinct().single())
        mobile.onBind = {}
        phone.was("1 starting", "1 failed vpn", "1 ready")
    }

    @Test
    fun `a VPN lets nobody past it to the server`() {
        wifi.onBind = { throw SocketException(EPERM) }
        order()
        phone.was("1 starting", "1 failed vpn")
        assertEquals("bind", wifi.steps.distinct().single())
        phone.give(mobile)
        wifi.onBind = {}
        phone.was("1 starting", "1 failed vpn", "1 ready")
    }

    @Test
    fun `a VPN that comes while it is in use`() {
        val lines = ready()
        mobile.onBind = { throw SocketException(EPERM) }
        lines[0].order(site.localPort)
        assertEquals(1, lines[0].byte())
        assertEquals(Answer.NO_MOBILE.ordinal, lines[0].byte())
        phone.was("1 starting", "1 ready", "1 failed vpn")
        for (line in lines) assertEquals(-1, line.byte())
        mobile.onBind = {}
        phone.was("1 starting", "1 ready", "1 failed vpn", "1 ready")
    }

    @Test
    fun `nothing gets through the mobile network`() {
        relay.whoami = { null }
        phone.mobile = mobile
        val took = seconds {
            order()
            phone.was("1 starting", "1 failed blocked")
        }
        assertTrue("$took", took in 8.9..12.0)
        relay.whoami = { FakeRelay.http(200, "198.51.100.7") }
        phone.was("1 starting", "1 failed blocked", "1 ready")
    }

    @Test
    fun `nothing gets through any more, and Android keeps the mobile network`() {
        for (suspended in listOf(false, true)) {
            val number = if (suspended) 2L else 1L
            phone.mobile = mobile
            order(number)
            eventually(ShareState.READY to number) { phone.last?.run { state to open } }
            val lines = relay.lines(8)
            phone.advance(60 * SECOND)
            relay.whoami = { null }
            mobile.onFind = { throw UnknownHostException() }
            mobile.suspended = suspended // Android says so, but it is not the reason to look
            for (line in lines.take(3)) line.miss()
            eventually(listOf("$number starting", "$number ready", "$number failed ${if (suspended) "no_signal" else "blocked"}")) { phone.states.takeLast(3) }
            for (line in lines) line.rest()
            relay.whoami = { FakeRelay.http(200, "198.51.100.7") }
            mobile.onFind = {}
            mobile.suspended = false
            eventually("$number ready") { phone.states.last() }
            relay.all()
        }
    }

    @Test
    fun `sites that cannot be had while the mobile network is fine`() {
        val lines = ready()
        for (line in lines.take(3)) line.miss()
        Thread.sleep(2 * SECOND) // the third one counts as well by now
        assertEquals("it has just been proven", 1, asked())
        pass(60)
        lines[3].visit()
        for (line in lines.drop(4).take(2)) line.miss()
        assertEquals("two in a row are nothing", 1, asked())
        lines[6].miss(Answer.SLOW, "11.0.0.2")
        eventually(2) { asked() }
        for (line in relay.lines(6)) line.miss()
        assertEquals("not again within a minute", 2, asked())
        relay.line().visit()
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `as long as a site says something nobody doubts the mobile network`() {
        val lines = ready()
        val far = lines[0].visit()
        pass(60)
        for (line in lines.drop(1).take(4)) {
            far.say("x")
            assertEquals("x", lines[0].text(1))
            line.miss()
        }
        relay.all() // a question would have come by now
        assertEquals(1, asked())
        pass(5)
        lines[0].send("y".toByteArray()) // what is sent there proves nothing
        assertEquals("y", far.text(1))
        lines[5].miss()
        eventually(2) { asked() }
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `binding works but nothing is let through, because a VPN must be used`() {
        for (way in listOf(wifi, mobile)) way.onConnect = { throw ConnectException("connect failed: EACCES (Permission denied)") }
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 failed blocked")
    }

    @Test
    fun `the server cannot be reached`() {
        for (way in listOf(wifi, mobile)) way.names["localhost"] = listOf("11.0.0.3")
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 failed no_server")
        for (way in listOf(wifi, mobile)) way.names["localhost"] = listOf("127.0.0.1")
        phone.was("1 starting", "1 failed no_server", "1 ready")
    }

    @Test
    fun `there is no way to the server`() {
        phone.mobile = mobile
        order(server = null)
        phone.was("1 starting", "1 failed no_server")
        assertEquals(0, relay.sessions.size)
        order(count = 1)
        phone.was("1 starting", "1 failed no_server", "1 ready")
        assertEquals("1.1", relay.sessions.distinct().single())
    }

    @Test
    fun `the relay has no list yet`() {
        relay.phone = { FakeRelay.http(503) }
        relay.whoami = { FakeRelay.http(503) }
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 failed no_server")
        relay.whoami = { FakeRelay.http(200, "198.51.100.7") }
        relay.phone = { FakeRelay.UPGRADE }
        phone.was("1 starting", "1 failed no_server", "1 ready")
    }

    @Test
    fun `new attempts after 1, 2, 5 and then every 10 s`() {
        relay.phone = { FakeRelay.http(409) }
        phone.mobile = mobile
        order()
        eventually(48) { relay.sessions.size }
        val rounds = relay.requests.filter { it.session != null }.map { it.at }.sorted().chunked(8)
        for (round in rounds) assertTrue("all 8 at once: $rounds", round.last() - round.first() < SECOND)
        val pauses = rounds.zipWithNext { a, b -> (b.first() - a.first()).toDouble() / SECOND }
        for ((expected, pause) in listOf(1, 2, 5, 10, 10).zip(pauses)) assertTrue("$pauses", pause in expected - 0.1..expected + 2.0)
        phone.was("1 starting", "1 failed no_server")
    }

    @Test
    fun `a relay that closes at once what it has taken`() {
        relay.phone = { FakeRelay.UPGRADE.also { thread { runCatching { relay.lines(1).forEach { it.socket.close() } } } } }
        phone.mobile = mobile
        order()
        Thread.sleep(12 * SECOND)
        assertTrue("${relay.sessions.size}", relay.sessions.size in 16..40)
    }

    // What changes

    @Test
    fun `the mobile network is lost in use`() {
        val lines = ready()
        val far = lines[0].visit()
        lines[1].order(site.localPort, "11.0.0.2")
        assertEquals(1, lines[1].byte())
        eventually(1) { mobile.steps.count { it == "connect 11.0.0.2" } }
        val took = seconds {
            phone.give(null)
            assertEquals(-1, lines[0].byte())
            assertEquals(Answer.NO_MOBILE.ordinal, lines[1].byte())
            for (line in lines.drop(1)) assertEquals(-1, line.byte())
            assertEquals(-1, far.getInputStream().read())
        }
        assertTrue("$took", took < 5)
        phone.was("1 starting", "1 ready", "1 failed no_signal")
        assertFalse(phone.requests.single().closed)
        relay.all()
        val next = FakeMobile()
        phone.give(next)
        phone.was("1 starting", "1 ready", "1 failed no_signal", "1 ready")
        relay.lines(8)[0].visit()
        assertEquals("compare", next.steps.last())
        next.sockets.forEach { mobile.sockets += it }
    }

    @Test
    fun `another mobile network without a word about the first one`() {
        val lines = ready()
        val far = lines[0].visit()
        val open = CountDownLatch(1)
        relay.whoami = { open.await(); FakeRelay.http(200, "198.51.100.9") }
        val next = FakeMobile()
        phone.give(next)
        assertEquals("what goes through the first one is over", -1, far.getInputStream().read())
        lines[1].order(site.localPort)
        assertEquals(1, lines[1].byte())
        open.countDown()
        assertEquals(0, lines[1].byte())
        eventually("198.51.100.9") { phone.last!!.address }
        assertEquals(listOf("bind", "find localhost", "connect 127.0.0.1", "bind", "find site.example.com", "connect 11.0.0.1", "compare"), next.steps)
        phone.was("1 starting", "1 ready")
        next.sockets.forEach { mobile.sockets += it }
    }

    @Test
    fun `another SIM has another address, also as long as nobody knows it`() {
        ready()
        eventually("198.51.100.7" to 3) { phone.last!!.run { address to sim } }
        phone.sim = 4
        eventually("" to 4) { phone.last!!.run { address to sim } } // its network is not there yet
        relay.whoami = { FakeRelay.http(200, "198.51.100.9") }
        val next = FakeMobile()
        phone.give(next)
        eventually("198.51.100.9" to 4) { phone.last!!.run { address to sim } }
        next.sockets.forEach { mobile.sockets += it }
    }

    @Test
    fun `an address is that of the SIM whose network has asked for it`() {
        val open = CountDownLatch(1)
        relay.whoami = { open.await(); FakeRelay.http(200, "198.51.100.7") }
        mobile.sim = 3
        phone.mobile = mobile
        order()
        eventually(1) { asked() }
        phone.sim = 4 // the network of the first one is still there
        eventually(4) { phone.last!!.sim }
        open.countDown()
        phone.was("1 starting", "1 ready")
        pass(2)
        assertEquals("" to 4, phone.last!!.run { address to sim })

        relay.whoami = { FakeRelay.http(200, "198.51.100.9") }
        val next = FakeMobile(sim = 5)
        phone.give(next) // and this one is there before Android says that it uses that SIM
        eventually(2) { asked() }
        pass(2)
        assertEquals("" to 4, phone.last!!.run { address to sim })
        phone.sim = 5
        eventually("198.51.100.9" to 5) { phone.last!!.run { address to sim } }
        next.sockets.forEach { mobile.sockets += it }
    }

    @Test
    fun `another way to the server`() {
        val lines = ready()
        val far = lines[0].visit()
        relay.line()
        val lan = FakeWay()
        order(count = 1, server = lan)
        for (line in lines.drop(1)) assertEquals(-1, line.byte())
        val next = relay.lines(8)
        assertEquals("1.1", next.map { it.request.session }.distinct().single())
        assertEquals(8, lan.sockets.size)
        far.say("still here")
        assertEquals("still here", lines[0].text(10))
        next[0].visit()
        phone.was("1 starting", "1 ready")
        assertEquals(1, relay.requests.count { "whoami" in it.path })
        lan.sockets.forEach { wifi.sockets += it }
    }

    @Test
    fun `a new number while it is ready`() {
        val lines = ready()
        val far = lines[0].visit()
        relay.line()
        relay.whoami = { FakeRelay.http(200, "198.51.100.9") }
        order(number = 5, key = "another-key")
        phone.was("1 starting", "1 ready", "5 starting", "5 ready")
        for (line in lines.drop(1)) assertEquals(-1, line.byte())
        eventually("198.51.100.9") { phone.last!!.address }
        eventually(19) { relay.requests.size } // 8 and 1 for each number, and the one in the place of the first
        val asked = relay.requests.takeLast(9)
        assertEquals("Bearer another-key", asked.map { it.fields["authorization"] }.distinct().single())
        assertEquals(listOf("5.0"), asked.mapNotNull { it.session }.distinct())
        far.say("still here")
        assertEquals("still here", lines[0].text(10))
        order(number = 4)
        order(number = 1, count = 7)
        relay.all()
        phone.was("1 starting", "1 ready", "5 starting", "5 ready")
        assertEquals("5.0", relay.sessions.last())
        assertEquals("the mobile network is the same", 1, phone.requests.size)
    }

    @Test
    fun `the relay has been restarted`() {
        val lines = ready()
        val far = lines[0].visit()
        relay.hangUp()
        assertEquals(-1, far.getInputStream().read())
        relay.lines(8)[0].visit()
        phone.was("1 starting", "1 ready")
    }

    @Test
    fun `the key is out of date`() {
        val lines = ready()
        val far = lines[0].visit()
        relay.line()
        relay.phone = { FakeRelay.http(401) }
        lines[1].order(site.localPort, "nobody.example.com")
        phone.was("1 starting", "1 ready", "1 idle")
        for (line in lines.drop(2)) assertEquals(-1, line.byte())
        val asked = relay.requests.size
        far.say("still here")
        assertEquals("still here", lines[0].text(10))
        Thread.sleep(3 * SECOND)
        assertEquals("it does not try again", asked, relay.requests.size)
        assertFalse(phone.requests.single().closed)
        assertEquals(1, phone.last!!.busy)
        far.close()
        lines[0].socket.close()
        eventually(0) { phone.last!!.busy } // only then the main process lets go
        assertEquals(10L, phone.used.get())
        assertTrue(phone.requests.single().closed)
        relay.phone = { FakeRelay.UPGRADE }
        order(count = 1)
        order(number = 2)
        phone.was("1 starting", "1 ready", "1 idle", "2 starting", "2 ready")
        assertEquals("2.0", relay.sessions.last())
    }

    @Test
    fun `what goes on after that does not go on abroad`() {
        val lines = ready()
        val far = lines[0].visit()
        relay.phone = { FakeRelay.http(401) }
        lines[1].visit()
        phone.was("1 starting", "1 ready", "1 idle")
        mobile.roaming = true
        phone.give(mobile)
        assertEquals(-1, far.getInputStream().read())
        phone.was("1 starting", "1 ready", "1 idle")
        eventually(0) { phone.last!!.busy }
        assertTrue(phone.requests.single().closed)
    }

    @Test
    fun `the key is out of date when it asks for its address`() {
        relay.phone = { null }
        relay.whoami = { FakeRelay.http(401) }
        phone.mobile = mobile
        order()
        phone.was("1 starting", "1 idle")
        assertTrue(phone.requests.single().closed)
    }

    @Test
    fun `an answer for an earlier number does not count`() {
        val late = CountDownLatch(1)
        relay.phone = { if (it.session == "1.0") { late.await(); FakeRelay.http(401) } else FakeRelay.UPGRADE }
        phone.mobile = mobile
        order()
        eventually(8) { relay.sessions.size }
        order(number = 2)
        phone.was("1 starting", "2 starting", "2 ready")
        late.countDown()
        Thread.sleep(2 * SECOND)
        phone.was("1 starting", "2 starting", "2 ready")
    }

    // The end

    @Test
    fun `5 minutes without data`() {
        val lines = ready()
        val far = lines[0].visit()
        pass(290)
        far.say("x")
        assertEquals("x", lines[0].text(1))
        order(count = 1) // that is no data
        relay.lines(9)
        pass(290)
        phone.was("1 starting", "1 ready")
        pass(10)
        phone.was("1 starting", "1 ready", "1 idle")
        assertEquals(-1, far.getInputStream().read())
        assertEquals(-1, lines[0].byte())
        assertTrue(phone.requests.single().closed)
        assertFalse(phone.awake)
        eventually(listOf("share")) { threads() }
    }

    @Test
    fun `5 minutes of failing`() {
        order()
        phone.was("1 starting", "1 failed no_signal")
        phone.advance(300 * SECOND)
        phone.was("1 starting", "1 failed no_signal", "1 idle")
        assertTrue(phone.requests.all { it.closed })
        phone.mobile = mobile
        order(number = 2)
        phone.was("1 starting", "1 failed no_signal", "1 idle", "2 starting", "2 ready")
    }

    @Test
    fun `stop, whatever hangs`() {
        val lines = ready()
        mobile.onFind = { if (it == "forever.example.com") never.await() }
        val far = lines[0].visit() // talks without end to a relay that does not read
        val talks = thread { runCatching { while (true) far.say("x".repeat(100_000)) } }
        val deaf = lines[1].visit() // does not read what it is sent without end
        val sends = thread { runCatching { while (true) lines[1].send(ByteArray(100_000)) } }
        lines[2].order(site.localPort, "forever.example.com")
        lines[3].order(site.localPort, "11.0.0.2")
        eventually(true) { "connect 11.0.0.2" in mobile.steps && "find forever.example.com" in mobile.steps }
        var before = -1L // until nothing gets through any more
        while (phone.used.get() != before) { before = phone.used.get(); Thread.sleep(3 * SECOND) }
        val took = System.nanoTime()
        engine.stop()
        phone.was("1 starting", "1 ready", "1 idle")
        eventually(true) { (wifi.sockets + mobile.sockets).all(Socket::isClosed) }
        talks.join()
        sends.join()
        eventually(listOf("share", "share relay")) { threads().sorted() } // the worker, and the lookup
        assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - took) < 1_000)
        assertTrue(phone.requests.single().closed)
        deaf.close()
        order(number = 1) // after a stop any number will do
        phone.was("1 starting", "1 ready", "1 idle", "1 starting", "1 ready")
    }

    @Test
    fun `stop while it fails`() {
        phone.off = true
        order()
        phone.was("1 failed no_mobile")
        engine.stop()
        phone.was("1 failed no_mobile", "1 idle")
        phone.off = false
        phone.mobile = mobile
        Thread.sleep(12 * SECOND)
        assertEquals("it has given up", 0, phone.requests.size)
        phone.was("1 failed no_mobile", "1 idle")
    }

    @Test
    fun `stop while it is starting`() {
        relay.phone = { null }
        relay.whoami = { null }
        wifi.onFind = { never.await() }
        phone.mobile = mobile
        order()
        eventually(1) { relay.requests.size }
        engine.stop()
        phone.was("1 starting", "1 idle")
        eventually(true) { (wifi.sockets + mobile.sockets).all(Socket::isClosed) && phone.requests.all { it.closed } }
        engine.stop()
        Thread.sleep(2 * SECOND)
        phone.was("1 starting", "1 idle")
    }

    @Test
    fun `one report a second while data flows`() {
        val lines = ready()
        val far = lines[0].visit()
        val before = phone.reports.get()
        val size = 200
        val took = seconds {
            repeat(size) {
                far.say("x")
                assertEquals("x", lines[0].text(1))
                Thread.sleep(SECOND / 20)
            }
        }
        eventually(size.toLong()) { phone.used.get() }
        val reports = phone.reports.get() - before
        assertTrue("$reports in $took s", reports > took / 3 && reports <= took + 2)
    }

    private companion object {
        const val SECOND = 50L
        const val KEY = "AbC-_123"
        const val EPERM = "Binding socket to network 100 failed: EPERM (Operation not permitted)"
    }
}
