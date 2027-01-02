package dev.smsrelay

import dev.smsrelay.FakeServer.Companion.item
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.net.ServerSocket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.concurrent.thread

class LoopTest {
    @get:Rule val folder = TemporaryFolder()
    private val server = FakeServer()
    private val elsewhere = FakeServer()
    private val host = FakeHost(server.address)
    private val radio = FakeRadio()
    private lateinit var db: JdbcDb
    private lateinit var store: Store
    private lateinit var loop: Loop

    @Before fun setUp() {
        db = JdbcDb(folder.newFile("web.db"))
        store = Store(db, 1) { 1_800_000_000_000L + host.time }
        loop = Loop(store, Sender(store, radio) { host.time }, host)
        host.loop = loop
    }

    @After fun tearDown() {
        elsewhere.close()
        loop.alone {}
        server.close()
        db.close()
    }

    private fun receive(text: String) = store.received(IncomingSms("95588", text, 1000, 1, 0))
    private fun waiting() = store.counts().waiting

    /** Starts the loop and gets it to the point where it waits for something to send. */
    private fun held(): FakeServer.Request {
        loop.start()
        server.next().also { assertEquals("the first one only asks how things are", 0, it.wait) }.send()
        return server.next().also { assertEquals(240, it.wait) }
    }

    /** As [Web.move] does it. What went wrong, or null. */
    private fun move(address: String): CompletableFuture<Throwable?> =
        CompletableFuture.supplyAsync { runCatching { loop.move(address) }.exceptionOrNull().also { loop.start() } }

    @Test fun `uploads first, then waits for something to send`() {
        receive("a")
        loop.start()
        val upload = server.next()
        assertEquals("Bearer device.secret", upload.token)
        assertEquals("Test", upload.body.getJSONObject("phone").getString("model"))
        assertEquals(0, upload.wait)
        assertEquals(listOf("a"), upload.texts)
        assertEquals("not before the server has confirmed it", 1, waiting())
        upload.send()
        val poll = server.next()
        assertEquals(240, poll.wait)
        assertEquals(0, poll.events.size)
        assertEquals(0, waiting())
        assertEquals(1, host.uploaded.size)
        host.sleepsFor(265_000)
        assertTrue(loop.connected)
        poll.send()
        assertEquals(240, server.next().wait)
    }

    @Test fun `a new SMS does not wait for the held request`() {
        held()
        receive("a")
        loop.wake()
        server.next().run { assertEquals(listOf("a"), texts); send() }
        assertEquals(240, server.next().wait)
        eventually(0) { waiting() }
    }

    @Test fun `an SMS that comes during an upload goes with the next one`() {
        receive("a")
        loop.start()
        val first = server.next()
        receive("b")
        loop.wake()
        server.quiet()
        first.send()
        server.next().run { assertEquals(listOf("b"), texts); send() }
        assertEquals(240, server.next().wait)
    }

    @Test fun `the phone sleeps while it waits, and only then`() {
        val poll = held()
        eventually(false) { host.awake }
        poll.code(500)
        host.pause(2000)
        val again = server.next()
        assertTrue(host.awake)
        again.send()
        server.next()
        eventually(false) { host.awake }
        loop.stop()
        assertNotNull(host.ended.poll(5, SECONDS))
        assertFalse(host.awake)
    }

    @Test fun `sends what the server wants sent, and reports it`() {
        held().send(item("a"))
        server.next().run { assertEquals(listOf("accepted null"), states); send() }
        server.next()
        store.result("a", 0, -1)
        loop.wake()
        server.next().run { assertEquals(listOf("sent null"), states); send() }
        assertEquals(240, server.next().wait)
        assertEquals(1, radio.calls.size)
    }

    @Test fun `what comes with the answer to an upload is offered again`() {
        receive("a")
        loop.start()
        server.next().send(item("a"), telegram = false)
        server.next().run { assertEquals(true, telegram); send(item("a"), telegram = false) }
        server.next().run { assertEquals(listOf("accepted null"), states); assertEquals(false, telegram); send() }
        server.next()
        assertEquals(1, radio.calls.size)
    }

    @Test fun `switches Telegram as it was switched on the page, and says so at once`() {
        held().run { assertEquals(true, telegram); send(telegram = false) }
        server.next().run { assertEquals(0, wait); assertEquals(false, telegram); assertEquals(false, host.telegram); send() }
        server.next().run { assertEquals("once is enough", 240, wait); assertEquals(false, telegram) }
    }

    @Test fun `switched at the phone, the server hears of it at once`() {
        held()
        host.telegram = false
        loop.wake()
        server.next().run { assertEquals(240, wait); assertEquals(false, telegram) }
    }

    @Test fun `switched on the page and in the same moment at the phone, the server hears both in this order`() {
        host.onSwitch = { host.telegram = true; loop.wake() }
        held().send(telegram = false)
        server.next().run { assertEquals("else it would ask for it again", false, telegram); code(500) }
        server.next().run { assertEquals("also if it did not hear it the first time", false, telegram); send() }
        server.next().run { assertEquals(true, telegram); send() }
        server.next().run { assertEquals(240, wait); assertEquals(true, telegram) }
    }

    @Test fun `a switch does not wait for an SMS that has to wait`() {
        held().send(item("a"), item("b"), telegram = false)
        server.next().run { assertEquals(listOf("accepted null"), states); assertEquals(false, telegram); send(item("b")) }
        host.pause(30_000)
        server.next().send(item("b"), telegram = true)
        server.next().run { assertEquals(0, wait); assertEquals(true, telegram); send(item("b")) }
        host.sleepsFor(30_000)
        server.quiet()
        assertEquals(1, radio.calls.size)
    }

    @Test fun `a phone whose bot is gone says that there is nothing to switch`() {
        host.onSwitch = { host.telegram = null }
        held().send(telegram = false)
        server.next().run { assertEquals(JSONObject.NULL, telegram); send() }
        server.next().run { assertEquals(240, wait); assertEquals(JSONObject.NULL, telegram) }
    }

    @Test fun `the hourly job switches Telegram too, and says so before it ends`() {
        val job = thread { assertTrue(loop.once()) }
        server.next().send(telegram = false)
        server.next().run { assertEquals(false, telegram); send() }
        job.join(5000)
        assertEquals(false, host.telegram)
        server.quiet()
    }

    @Test fun `what the server says about sharing is handed on, also that it says nothing`() {
        held().send(share = ShareWish(5, "key"))
        server.next().send(share = ShareWish())
        server.next().send()
        server.next()
        assertEquals(listOf(null, ShareWish(5, "key"), ShareWish(), null), host.wishes)
    }

    @Test fun `it is handed on from the answer to an upload too, the next one can take four minutes`() {
        receive("a")
        loop.start()
        server.next().send(share = ShareWish())
        assertEquals(240, server.next().wait)
        assertEquals(listOf<ShareWish?>(ShareWish()), host.wishes)
        receive("b")
        loop.wake()
        server.next().send(share = ShareWish(5, "key"))
        server.next()
        assertEquals(listOf<ShareWish?>(ShareWish(), ShareWish(5, "key")), host.wishes)
    }

    @Test fun `a new number, and then each other state, is told at once and once`() {
        host.onWish = {
            if (it != null) {
                host.share = "starting"
                loop.wake()
            }
        }
        held().run { assertEquals("idle", share); send(share = ShareWish(5, "key")) }
        server.next().run { assertEquals("starting", share); assertEquals(240, wait) }
        server.quiet()
        host.share = "ready"
        loop.wake()
        server.next().run { assertEquals("ready", share); assertEquals(240, wait) }
        server.quiet()
    }

    @Test fun `a state that changes during a request is told with the next one`() {
        receive("a")
        loop.start()
        val upload = server.next()
        host.share = "failed"
        loop.wake()
        server.quiet()
        upload.send()
        server.next().run { assertEquals("failed", share); send() }
        assertEquals(240, server.next().wait)
    }

    @Test fun `sharing does not wait for an SMS that has to wait`() {
        held().send(item("a"), item("b"), share = ShareWish(5, "key"))
        server.next().run { assertEquals(listOf("accepted null"), states); send(item("b"), share = ShareWish(5, "key")) }
        eventually(listOf(null, ShareWish(5, "key"), ShareWish(5, "key"))) { host.wishes.toList() } // it does no harm twice
        host.sleepsFor(30_000)
        host.share = "ready"
        loop.wake()
        server.next().run { assertEquals("ready", share); send(item("b"), share = ShareWish()) }
        host.sleepsFor(30_000)
        server.quiet()
        assertEquals(1, radio.calls.size)
    }

    @Test fun `nothing that goes wrong with sharing stops the SMS`() {
        host.onWish = { throw IllegalStateException() }
        held().send(item("a"), share = ShareWish(5, "key"))
        server.next().run { assertEquals(listOf("accepted null"), states); send() }
        assertEquals(240, server.next().wait)
        assertTrue(loop.connected)
        assertEquals(1, radio.calls.size)
    }

    @Test fun `a late answer, or one for a pairing the app no longer has, says nothing about sharing`() {
        val late = held()
        host.wishes.clear()
        host.time += 301_000
        late.send(share = ShareWish(5, "key"))
        val old = server.next()
        host.paired = Pairing(server.address, "other.secret")
        old.send(share = ShareWish(6, "key"))
        server.next()
        assertEquals(emptyList<ShareWish?>(), host.wishes)
    }

    @Test fun `numbers without end do not empty the battery`() {
        host.onWish = { loop.wake() }
        loop.start()
        repeat(21) { server.next().send(share = ShareWish(it + 1L, "key")) }
        host.sleepsFor(60_000)
        server.quiet()
    }

    @Test fun `the second SMS waits for the result of the first, without a race of requests`() {
        held().send(item("a"), item("b"))
        server.next().run { assertEquals(listOf("accepted null"), states); send(item("b")) }
        host.pause(30_000)
        server.next().run { assertEquals("somebody waits", 0, wait); send(item("b")) }
        host.sleepsFor(30_000)
        server.quiet()
        assertEquals(1, radio.calls.size)
        store.result("a", 0, -1)
        loop.wake()
        server.next().run { assertEquals(listOf("sent null"), states); send() }
        server.next().send(item("b"))
        eventually(2) { radio.calls.size }
    }

    @Test fun `an answer that was read late is not acted upon`() {
        val poll = held()
        host.time += 301_000 // the phone was asleep, and so was the alarm
        poll.send(item("a"), telegram = false)
        server.next().run { assertEquals(240, wait); assertEquals(true, telegram); send(item("a", expired = true), telegram = false) }
        server.next().run { assertEquals(listOf("failed expired"), states); assertEquals(false, telegram); send() }
        assertEquals(0, radio.calls.size)
    }

    @Test fun `pauses after failures grow, and are five minutes after an hour`() {
        receive("a")
        loop.start()
        for (pause in listOf(2000L, 5000, 15_000, 30_000, 60_000, 60_000)) {
            server.next().code(502)
            host.pause(pause)
        }
        assertEquals(502, (loop.problem as ServerException).code)
        server.next()
        host.time += 3_600_000
        loop.onAlarm()
        host.pause(300_000)
        val last = server.next()
        assertFalse(loop.connected)
        last.send()
        server.next().code(500)
        assertEquals("after a success it starts at the beginning", 0, waiting())
        host.sleepsFor(2000)
        loop.stop()
        loop.start()
        server.next().code(500)
        host.sleepsFor(2000)
    }

    @Test fun `a new network starts again at once`() {
        loop.start()
        for (pause in listOf(2000L, 5000)) {
            server.next().code(502)
            host.pause(pause)
        }
        server.next().code(502)
        host.sleepsFor(15_000)
        loop.networkChanged()
        server.next().code(502)
        host.sleepsFor(2000)
        loop.networkChanged()
        server.next().send()
        server.next()
        loop.networkChanged()
        assertEquals("also a held request, whose connection is dead now", 240, server.next().wait)
    }

    @Test fun `only the alarm ends the held request`() {
        fun silent(wait: Int, next: Int) {
            host.sleepsFor((wait + 25) * 1000L)
            host.advance((wait + 25) * 1000L)
            assertEquals(next, server.next().wait)
        }
        held()
        silent(240, 240)
        silent(240, 120)
        assertTrue("the next request shows how things are", loop.connected)
        silent(120, 120)
        silent(120, 60)
        silent(60, 60)
        silent(60, 60)
        loop.networkChanged()
        assertEquals(240, server.next().wait)
    }

    @Test fun `silence now and then does not shorten the wait for good`() {
        held()
        repeat(4) {
            host.advance(265_000)
            server.next().run { assertEquals(240, wait); send() }
            server.next()
        }
    }

    @Test fun `a request that never got out is a failure, however long it took`() {
        ServerSocket(0).use { mute ->
            held()
            host.paired = Pairing("https://localhost:${mute.localPort}", "device.secret")
            loop.networkChanged()
            mute.accept().use { host.time += 31_000 } // the connection opens, but nobody answers the TLS handshake
            host.sleepsFor(2000)
            assertFalse(loop.connected)
        }
    }

    @Test fun `news keeps the phone awake only if there is a loop`() {
        loop.wake()
        assertFalse(host.awake)
    }

    @Test fun `an alarm for an earlier wait changes nothing`() {
        held()
        host.sleepsFor(265_000)
        host.advance(264_999)
        server.quiet()
        host.advance(1)
        assertEquals(240, server.next().wait)
    }

    @Test fun `a connection that ends after a while is no failure, one that ends at once is`() {
        val poll = held()
        host.time += 31_000
        poll.hangUp()
        val next = server.next()
        assertEquals(240, next.wait)
        next.hangUp()
        host.sleepsFor(2000)
    }

    @Test fun `answers that make no sense confirm nothing`() {
        receive("a")
        loop.start()
        val pauses = listOf(2000L, 5000, 15_000, 30_000, 60_000).iterator()
        for (nonsense in listOf("", "<html>", "[]", "{}", """{"send":7}""")) {
            server.next().raw(nonsense)
            host.pause(pauses.next())
            assertEquals(1, waiting())
        }
        server.next().raw("""{"send":[7,null,{},{"id":5},{"id":"x"}],"more":true}""")
        eventually(0) { waiting() }
        server.next().raw("""{"send":[7,null,{},{"id":5},{"id":"x"}]}""")
        server.next().run { assertEquals("an SMS without contents is not sent", listOf("failed expired"), states); send() }
        assertEquals(0, radio.calls.size)
    }

    @Test fun `an event the server does not take holds up nobody`() {
        listOf("a", "bad", "c").forEach(::receive)
        loop.start()
        server.next().run { assertEquals(3, events.size); code(400) }
        server.next().run { assertEquals(listOf("a"), texts); send() }
        server.next().run { assertEquals(listOf("bad"), texts); code(413) }
        server.next().run { assertEquals("without the event it works", 0, events.size); send() }
        server.next().run { assertEquals(listOf("c"), texts); send() }
        assertEquals(240, server.next().wait)
        assertEquals(Store.Counts(0, 1, 0), store.counts())
    }

    @Test fun `a server that takes nothing at all gets everything later`() {
        listOf("a", "b").forEach(::receive)
        loop.start()
        repeat(3) { server.next().code(400) }
        host.pause(2000)
        assertEquals(Store.Counts(2, 0, 0), store.counts())
        server.next().run { assertEquals(listOf("a", "b"), texts); send() }
        eventually(0) { waiting() }
    }

    @Test fun `401 stops everything and keeps the SMS`() {
        receive("a")
        loop.start()
        server.next().code(401)
        assertNotNull(host.ended.poll(5, SECONDS))
        assertEquals(listOf(host.paired), host.rejected)
        assertFalse(loop.running)
        assertEquals(1, waiting())
        server.quiet()
        // The hourly job tries again.
        val job = thread { assertTrue(loop.once()) }
        server.next().run { assertEquals(listOf("a"), texts); send() }
        server.next().run { assertEquals(0, wait); send() }
        job.join(5000)
        assertEquals(0, waiting())
    }

    @Test fun `the server knows the phone no more while a request is held`() {
        held().code(401)
        assertNotNull(host.ended.poll(5, SECONDS))
        assertEquals(1, host.rejected.size)
    }

    @Test fun `an answer for a pairing the app no longer has`() {
        val poll = held()
        host.paired = Pairing(server.address, "other.secret")
        poll.send(item("a"), telegram = false)
        server.next().run { assertEquals("Bearer other.secret", token); assertEquals(true, telegram); send() }
        assertEquals(0, radio.calls.size)

        receive("b")
        loop.wake()
        val upload = server.next()
        host.paired = null
        upload.send()
        assertNotNull(host.ended.poll(5, SECONDS))
        assertEquals("nothing was confirmed", 1, waiting())
    }

    @Test fun `pairing anew waits until the request under way is over`() {
        held()
        loop.alone {
            store.clear()
            host.paired = Pairing(server.address, "other.secret")
        }
        assertFalse(loop.running)
        loop.start()
        assertEquals("Bearer other.secret", server.next().token)
    }

    @Test fun `the server has moved, and what is not uploaded yet goes there`() {
        held()
        receive("a")
        val moved = move(elsewhere.address)
        val question = elsewhere.next()
        assertNull("first it is only asked what it is", elsewhere.looks.single().getHeader("Authorization"))
        assertEquals("Bearer device.secret", question.token)
        assertEquals("only a question", 0 to 0, question.wait to question.events.size)
        receive("b")
        loop.wake()
        loop.start()
        server.quiet()
        elsewhere.quiet()
        assertEquals("not before it has answered", Pairing(server.address, "device.secret"), host.paired)
        question.send(item("x"), telegram = false)
        assertNull(moved.get(5, SECONDS))
        assertEquals(Pairing(elsewhere.address, "device.secret"), host.paired)
        elsewhere.next().run { assertEquals(listOf("a", "b"), texts); assertEquals(true, telegram); send() }
        elsewhere.next().run { assertEquals(240, wait); send(item("x"), telegram = false) }
        elsewhere.next().run { assertEquals(listOf("accepted null"), states); assertEquals(false, telegram); send() }
        assertEquals(1, radio.calls.size)
        server.quiet()
    }

    @Test fun `at an address that does not work nothing has changed`() {
        fun stays(address: String, words: String, reply: () -> Unit) {
            held()
            receive("a")
            val moved = move(address)
            reply()
            val said = ServerStatus.movingFailed(moved.get(5, SECONDS)!!)
            assertTrue("$said, not $words", said.startsWith(words))
            server.next().run { assertEquals("goes on where it was", listOf("a"), texts); send() }
            assertEquals(240, server.next().wait)
            loop.stop()
        }
        val replies = listOf<Pair<String, FakeServer.Request.() -> Unit>>(
            "那边的服务器不认识这台手机" to { code(401) },
            "这个地址上没有 GeoVoice" to { code(404) },
            "连不上：服务器不接受这个请求（HTTP 307）" to { code(307) },
            "连不上：服务器出错（HTTP 500）" to { code(500) },
            "连不上：看不懂服务器的回答" to { raw("<html>") },
            "连不上：看不懂服务器的回答" to { raw("{}") },
            "连不上：连接中断" to { hangUp() },
        )
        for ((words, reply) in replies) stays(elsewhere.address, words) { elsewhere.next().reply() }
        stays("http://localhost:${ServerSocket(0).use { it.localPort }}", "连不上：请检查手机的网络和地址") {}
        // A slip in the address: whatever is there gets to know nothing.
        elsewhere.looks.clear()
        val strangers = listOf(
            "这个地址上没有 GeoVoice" to MockResponse().setBody("<html>ok</html>"),
            "这个地址上没有 GeoVoice" to MockResponse().setResponseCode(404).setBody("ok"),
            "这个地址上没有 GeoVoice" to MockResponse().setResponseCode(301).setHeader("Location", "${server.address}/healthz"),
            "连不上：服务器出错（HTTP 502）" to MockResponse().setResponseCode(502),
            "连不上：连接中断" to MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST),
        )
        for ((words, answer) in strangers) {
            elsewhere.look = { answer }
            stays(elsewhere.address, words) {}
        }
        elsewhere.quiet()
        for (look in elsewhere.looks) assertEquals("GET null 0", "${look.method} ${look.getHeader("Authorization")} ${look.bodySize}")
        assertEquals(Pairing(server.address, "device.secret"), host.paired)
        assertTrue("401 from there says nothing about here", host.rejected.isEmpty())
    }

    @Test fun `a pairing that was given up does not come back with the new address`() {
        held()
        val moved = move(elsewhere.address)
        val question = elsewhere.next()
        host.paired = null
        question.send()
        assertNotNull(moved.get(5, SECONDS))
        assertNull(host.paired)
    }

    @Test fun `a server that always switches does not empty the battery`() {
        loop.start()
        repeat(21) { i ->
            server.next().send(telegram = i % 2 == 0)
            server.next().send()
        }
        host.sleepsFor(60_000)
        server.quiet()
    }

    @Test fun `a server that always answers at once does not empty the battery`() {
        loop.start()
        repeat(21) { server.next().send() }
        host.sleepsFor(60_000)
        receive("a")
        loop.wake()
        server.quiet()
        host.advance(60_000)
        assertEquals(listOf("a"), server.next().texts)
    }

    @Test fun `an SMS that cannot be written down is not asked for in a race`() {
        val poll = held()
        db.broken = true
        poll.send(item("a"))
        for (pause in listOf(2000L, 5000, 15_000, 30_000, 60_000)) host.pause(pause)
        server.quiet()
        db.broken = false
        host.pause(60_000)
        server.next().send(item("a"))
        eventually(1) { radio.calls.size }
    }

    @Test fun `the hourly job does one round and nothing beside a loop that runs`() {
        receive("a")
        var ok = false
        val job = thread { ok = loop.once() }
        server.next().run { assertEquals(listOf("a"), texts); send() }
        server.next().run { assertEquals(0, wait); send(item("x")) }
        job.join(5000)
        assertTrue(ok)
        assertEquals(1, radio.calls.size)
        assertFalse(host.awake)
        assertFalse(loop.connected)

        loop.start()
        server.next().send()
        server.next()
        thread { ok = loop.once() }
        server.quiet()
        loop.stop()
    }

    @Test fun `stopped and started again there is one loop`() {
        held()
        loop.stop()
        loop.start()
        loop.start()
        server.next().run { assertEquals(0, wait); send() }
        server.next()
        server.quiet()
    }
}
