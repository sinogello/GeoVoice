package dev.callbridge

import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.OutputStream
import java.io.PrintStream
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.TimeUnit.SECONDS

class SignalingTest {
    private val server = MockWebServer()
    private val events = LinkedBlockingQueue<String>()
    private val sockets = LinkedBlockingQueue<WebSocket>()
    private val log = ByteArrayOutputStream()
    @Volatile private var inCall = false

    @Before fun start() { Log.out = PrintStream(log, true); server.start() }
    @After fun stop() { Log.out = System.out; server.shutdown() }

    private fun accept() = server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) { sockets += webSocket }
        override fun onMessage(webSocket: WebSocket, text: String) { events += "server got $text" }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
    }))

    private fun connect() = Signaling(
        Signaling.url(server.url("/").toString()), "secret-token", { inCall },
        { events += "up" }, { events += "down" }, { events += "got $it" }, secondMs = 20,
    ).apply { connect() }

    /** Drops the TCP connection without a word. The mock server offers no way to do that. */
    private fun cut() = MockWebServer::class.java.getDeclaredField("openClientSockets").apply { isAccessible = true }
        .get(server).let { it as Collection<*> }.forEach { (it as Closeable).close() }

    private fun next() = events.poll(5, SECONDS)
    private fun quietFor(ms: Long) = assertNull(events.poll(ms, MILLISECONDS))

    @Test fun `identifies itself and talks both ways`() {
        accept()
        val signaling = connect()
        assertEquals("up", next())
        val request = server.takeRequest()
        assertEquals("/ws/phone", request.path)
        assertEquals("Bearer secret-token", request.getHeader("Authorization"))
        sockets.take().send("hi")
        assertEquals("got hi", next())
        assertTrue(signaling.send("ho"))
        assertEquals("server got ho", next())
    }

    @Test fun `comes back after every kind of loss`() {
        accept()
        server.enqueue(MockResponse().setResponseCode(502))
        accept()
        accept()
        val signaling = connect()
        assertEquals("up", next())
        sockets.take().close(1001, "bye")
        assertEquals("down", next())
        assertFalse(signaling.send("x"))
        assertEquals("up", next())
        cut()
        assertEquals("down", next())
        assertEquals("up", next())
        assertTrue(signaling.send("y"))
        assertEquals("server got y", next())
        assertEquals(4, server.requestCount)
    }

    @Test fun `waits longer when it is not wanted`() {
        server.enqueue(MockResponse().setResponseCode(401))
        accept()
        accept()
        val signaling = connect()
        quietFor(400)           // 30 "seconds" are 600 ms here
        assertEquals("服务器不让拨号程序连接，可能是服务器还没有更新", signaling.problem)
        assertEquals("up", next())
        sockets.take().close(4000, "replaced")
        assertEquals("down", next())
        quietFor(400)
        assertEquals("up", next())
        assertTrue(log.toString(), "不让拨号程序连接" in log.toString() && "4000" in log.toString())
        assertFalse(log.toString(), "secret" in log.toString())
    }

    @Test fun `knows what is wrong as long as it is not connected`() {
        server.enqueue(MockResponse().setResponseCode(502).setHeadersDelay(200, MILLISECONDS))
        accept()
        val signaling = connect()
        assertEquals("正在连接服务器", signaling.problem)
        assertEquals("up", next())
        assertNull(signaling.problem)
        server.shutdown()
        assertEquals("down", next())
        Thread.sleep(200)       // it has tried again
        assertTrue(signaling.problem, signaling.problem!!.startsWith("连不上服务器（"))
        assertEquals(1, log.toString().lines().count { "服务器回应了 502。会自动重试" in it })
    }

    @Test fun `accepts the address of the server and the one of its socket`() {
        for (server in listOf("https://192.0.2.1", "https://192.0.2.1/", "wss://192.0.2.1", " https://192.0.2.1/ws/phone "))
            assertEquals("https://192.0.2.1/ws/phone", Signaling.url(server).toString())
        assertEquals("http://localhost:8080/ws/phone", Signaling.url("ws://localhost:8080").toString())
        assertEquals("https://192.0.2.1/other", Signaling.url("https://192.0.2.1/other").toString())
    }

    @Test fun `never sends the token in clear text`() {
        for (server in listOf("http://192.0.2.1", "ws://192.0.2.1/ws/phone", "192.0.2.1", ""))
            assertThrows(server, IllegalArgumentException::class.java) { Signaling.url(server) }
    }

    @Test fun `hurries during a call`() {
        inCall = true
        repeat(6) { server.enqueue(MockResponse().setResponseCode(503)) }
        accept()
        val start = System.nanoTime()
        connect()
        assertEquals("up", next())      // 1 + 2 + 3 + 3 + 3 + 3 instead of 61 seconds
        assertTrue((System.nanoTime() - start) / 1_000_000 < 900)
        assertEquals("the same problem is logged once", 1, log.toString().lines().count { "503" in it })
    }

    @Test fun `does not finish a long pause when somebody calls`() {
        repeat(6) { server.enqueue(MockResponse().setResponseCode(503)) }
        accept()
        connect()
        repeat(6) { server.takeRequest() }
        quietFor(200)           // of the 600 ms before the next one
        inCall = true
        assertEquals("up", events.poll(200, MILLISECONDS))
    }

    @Test fun `backs off up to 30 s`() {
        assertEquals(listOf(1L, 2L, 4L, 8L, 16L, 30L, 30L), (0..5).map(Signaling::delay) + Signaling.delay(1_000))
    }
}

class GuardTest {
    private val seen get() = "line seen $time"
    private val dial get() = "dial $time"
    private val events = mutableListOf<String>()
    private var time = 0L
    private var phone = FakePhone(events) { time }

    @Before fun quiet() { Log.out = PrintStream(OutputStream.nullOutputStream()) }
    @After fun loud() { Log.out = System.out }

    private fun watch(vararg notes: String, live: () -> Unit = {}) {
        val left = Leftover.read(notes.joinToString("") { "$it\n" }.reader().buffered()) ?: return
        val over = NO_JOURNAL.settle(left, phone, 3 * 3600_000L, { time }, { time += it; live() }) { mic, silenced ->
            events += "restore $mic $silenced"
        }
        assertTrue(over)
    }

    @Test fun `does nothing after an orderly end`() {
        phone.now = PhoneState(PhoneState.ACTIVE)
        watch(dial, "mic false", "silenced", seen, "over", "done")
        assertEquals(emptyList<String>(), events)
    }

    @Test fun `ends the call of a dead daemon`() {
        phone.now = PhoneState(PhoneState.ACTIVE)
        watch(dial, "mic false", "silenced", seen)
        assertEquals(listOf("press", "restore false true"), events)
        assertTrue("took $time ms", time < 2_000)
    }

    @Test fun `looks before it presses, but not for ever`() {
        phone.now = null
        watch(dial, seen) { if (events.isNotEmpty()) phone.now = PhoneState() }
        assertEquals(listOf("press", "restore null false"), events)
        assertTrue("took $time ms", time in 20_000..22_000)
    }

    @Test fun `keeps trying`() {
        var tries = 0
        phone.now = PhoneState(PhoneState.ACTIVE)
        phone.onPress = { if (++tries == 4) phone.now = PhoneState() }
        watch(dial, seen)
        assertEquals(List(4) { "press" } + "restore null false", events)
    }

    @Test fun `keeps trying when a stranger has rung in between`() {
        phone.now = PhoneState(PhoneState.ACTIVE, ringing = PhoneState.INCOMING)
        phone.keyWorks = false
        watch(dial, seen) {
            if (time == 600L) { phone.now = PhoneState(PhoneState.ACTIVE); phone.keyWorks = true }
        }
        assertEquals(List(3) { "press" } + "restore null false", events)
    }

    @Test fun `waits for a call that has not shown up yet`() {
        watch(dial) { if (time == 12_000L) phone.now = PhoneState(PhoneState.DIALING) }
        assertEquals(listOf("press", "restore null false"), events)
    }

    @Test fun `gives up waiting after a while`() {
        watch(dial)
        assertEquals(listOf("restore null false"), events)
        assertTrue("took $time ms", time in 30_000..31_000)
        time = 0
        watch(dial, "line stuck")
        assertTrue("took $time ms", time in 75_000..76_000)
    }

    @Test fun `waits for the end of a call in another app`() {
        phone.now = PhoneState(0, PhoneState.HOLDING, app = true)
        watch(dial, "mic false", "silenced", seen) {
            if (time in 1_000..3_600_000) assertEquals(listOf("restore false true"), events)
            if (time > 3_600_000 && "press" !in events) phone.now = PhoneState(0, PhoneState.HOLDING)
        }
        assertEquals(listOf("restore false true", "press"), events)
    }

    @Test fun `gives the audio back to somebody who takes over`() {
        phone.now = PhoneState(PhoneState.ACTIVE, PhoneState.HOLDING)
        watch(dial, "mic false", "silenced", seen) {
            if (time == 2_000L) assertEquals(listOf("restore false true"), events)
            if (time > 3_600_000) phone.now = PhoneState()
        }
        assertEquals(listOf("restore false true"), events)
        watch("mic false", "silenced", "restored")
        assertEquals(listOf("restore false true", "restore null false"), events)
    }

    private val answer = "answer 500 0"
    private val ringing = PhoneState(ringing = PhoneState.INCOMING)

    @Test fun `ends a call that was just being answered`() {
        for ((then, now) in listOf(ringing to ringing, PhoneState(PhoneState.ACTIVE) to PhoneState(PhoneState.ACTIVE), ringing to PhoneState(PhoneState.ACTIVE))) {
            events.clear()
            time = 1_000
            phone = FakePhone(events) { time }
            phone.now = then
            watch("silenced", answer) { if (events.isEmpty()) phone.now = now }
            assertEquals("$then, then $now", listOf("press", "restore null true"), events)
            assertTrue("took $time ms", time < 4_000)
        }
    }

    @Test fun `is done if the caller has given up`() {
        time = 1_000
        watch("silenced", answer)
        assertEquals(listOf("restore null true"), events)
        assertTrue("took $time ms", time < 4_000)
    }

    @Test fun `declines nobody else`() {
        phone.now = ringing
        phone.ended = true
        watch(answer)
        phone = FakePhone(events) { time }
        phone.now = ringing.copy(other = PhoneState.INCOMING)
        watch(answer) { if (time > 60_000) phone.now = PhoneState(other = PhoneState.INCOMING) }
        phone = FakePhone(events) { time }
        phone.now = ringing
        watch(answer) { phone.number = "95588" }        // ours has gone just now
        assertEquals(List(3) { "restore null false" }, events)
    }

    @Test fun `touches no call that is not ours`() {
        phone.now = PhoneState(PhoneState.ACTIVE)
        watch("mic true", "silenced")
        watch(dial, seen, "over")
        watch(dial, seen, "$seen taken")
        watch(dial, seen, "$seen doubt")
        phone.now = PhoneState(PhoneState.ACTIVE, PhoneState.HOLDING)
        watch(dial, seen) { if (time > 100_000) phone.now = PhoneState(PhoneState.ACTIVE) }
        assertEquals(listOf("restore true true") + List(4) { "restore null false" }, events)
    }
}

class PhoneCallTest {
    private val log = ByteArrayOutputStream()

    @Before fun catchLog() { Log.out = PrintStream(log, true) }
    @After fun releaseLog() { Log.out = System.out }

    @Test fun `does not wait for the system for ever, and does not fall over it`() {
        PhoneCall { null }.answer()
        val start = System.nanoTime()
        PhoneCall { Thread.sleep(20_000); null }.silence()
        assertTrue((System.nanoTime() - start) / 1_000_000 < 4_000)
        assertEquals(log.toString(), 2, log.toString().lines().count { "没有成功" in it })
    }
}

class ShellTest {
    @Test fun `returns text and exit code`() {
        assertEquals("a b\n", Shell.run("echo", "a b")!!.text)
        assertEquals(3, Shell.run("sh", "-c", "echo oops >&2; exit 3")!!.code)
        assertEquals("oops\n", Shell.run("sh", "-c", "echo oops >&2")!!.text)
        assertNull(Shell.run("/no/such/tool"))
    }

    @Test fun `copes with a lot of output`() {
        assertEquals(200_000, Shell.run("sh", "-c", "yes 123456789 | head -n 20000")!!.text.length)
    }

    @Test fun `does not wait for ever`() {
        val start = System.nanoTime()
        assertNull(Shell.run("sleep", "20", timeoutMs = 300))
        assertTrue((System.nanoTime() - start) / 1_000_000 < 3_000)
    }
}
