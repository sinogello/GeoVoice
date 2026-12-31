package dev.smsrelay

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private const val MINUTE = 60_000L

/** At most once, and never through the wrong SIM. */
class SenderTest {
    @get:Rule val folder = TemporaryFolder()
    private val file by lazy { folder.newFile("web.db") }
    private val radio = FakeRadio()
    private var time = 1_800_000_000_000L
    private var sinceBoot = 60 * MINUTE
    private var boot = 7
    private lateinit var db: JdbcDb
    private lateinit var store: Store
    private lateinit var sender: Sender

    @Before fun open() {
        db = JdbcDb(file)
        store = Store(db, boot) { time }
        sender = Sender(store, radio) { sinceBoot }
    }

    @After fun close() = db.close()

    /** The process dies and starts again. */
    private fun restart(newBoot: Int = boot) {
        close()
        boot = newBoot
        open()
    }

    private fun item(id: String, to: String = "138 0013 8001", text: String = "hello", sub: Int = 1, expired: Boolean = false) =
        Item(id, sub, to, text, expired)

    /** What is on its way to the server, and takes it away as if it had been confirmed. */
    private fun reports(): List<String> {
        val events = store.first(100, 1_000_000)
        store.confirm(events)
        return events.map { JSONObject(it.body) }.map { "${it.getString("id")} ${it.getString("state")} ${it.opt("error")}" }
    }

    private fun refused(error: String, item: Item) {
        assertTrue(sender.take(item))
        assertEquals(listOf("${item.id} failed $error"), reports())
        // The answer stays the same, even if the reason is gone.
        radio.mayS = true
        radio.sims = listOf(CHINA_MOBILE, HONG_KONG)
        assertTrue(sender.take(item.copy(to = "13800138001", expired = false)))
        assertEquals(listOf("${item.id} failed $error"), reports())
        assertEquals(emptyList<FakeRadio.Call>(), radio.calls)
    }

    @Test fun `sends once and reports it`() {
        assertTrue(sender.take(item("a", text = "你好")))
        assertEquals(listOf(FakeRadio.Call("a", 1, "13800138001", listOf("你好"))), radio.calls)
        assertEquals(listOf("a accepted null"), reports())
        assertTrue(store.result("a", 0, -1))
        assertEquals(listOf("a sent null"), reports())
    }

    @Test fun `the same SMS again is only reported again`() {
        sender.take(item("a"))
        sender.take(item("a"))
        assertEquals("no second report while the first one waits", listOf("a accepted null"), reports())
        sender.take(item("a"))
        assertEquals(listOf("a accepted null"), reports())
        store.result("a", 0, -1)
        reports()
        sender.take(item("a", expired = true))
        assertEquals(listOf("a sent null"), reports())
        restart()
        sender.take(item("a"))
        assertEquals(1, radio.calls.size)
    }

    @Test fun `it is on disk before Android gets it`() {
        radio.onSend = {
            val other = JdbcDb(file)
            assertTrue(Store(other, boot) { time }.knows("a"))
            other.close()
        }
        sender.take(item("a"))
        assertEquals(listOf("a accepted null"), reports())
    }

    @Test fun `killed between writing it down and sending`() {
        radio.onSend = { throw Error("killed") }
        try {
            sender.take(item("a"))
            fail()
        } catch (_: Error) {
        }
        restart()
        radio.onSend = {}
        radio.calls.clear()
        assertTrue(sender.take(item("a")))
        assertEquals("nobody knows whether it went out, so never again", emptyList<FakeRadio.Call>(), radio.calls)
        assertEquals(listOf("a accepted null"), reports())
        time += 10 * MINUTE
        store.sweep()
        assertEquals(emptyList<String>(), reports())
        time += 1
        store.sweep()
        store.sweep()
        assertEquals(listOf("a unknown no_result"), reports())
    }

    @Test fun `cannot be written down, so it is not sent`() {
        db.broken = true
        try {
            sender.take(item("a"))
            fail()
        } catch (_: IllegalStateException) {
        }
        assertEquals(emptyList<FakeRadio.Call>(), radio.calls)
        db.broken = false
        assertTrue(sender.take(item("a")))
        assertEquals(1, radio.calls.size)
    }

    @Test fun `a restart of the phone forgets the results, a late one still counts`() {
        sender.take(item("a"))
        restart()
        store.sweep()
        assertEquals("an update of the app loses no result", listOf("a accepted null"), reports())
        restart(newBoot = 8)
        store.sweep()
        assertEquals(listOf("a unknown no_result"), reports())
        assertTrue(store.result("a", 0, -1))
        assertEquals(listOf("a sent null"), reports())
        sender.take(item("a"))
        assertEquals(1, radio.calls.size)
    }

    @Test fun `a long SMS is sent once all parts are`() {
        sender.take(item("a", text = "字".repeat(100)))
        assertEquals(2, radio.calls.single().parts.size)
        reports()
        assertFalse(store.result("a", 1, -1))
        assertFalse("the same part twice is not two parts", store.result("a", 1, -1))
        assertEquals(emptyList<String>(), reports())
        restart()
        assertTrue(store.result("a", 0, -1))
        assertEquals(listOf("a sent null"), reports())
    }

    @Test fun `what the results of the parts mean`() {
        fun outcome(vararg results: Int) = SendRules.outcome(results.toList()).let { "${it.first} ${it.second}" }
        assertEquals("sent null", outcome(-1, -1, -1))
        assertEquals("failed partial:4", outcome(-1, 4))
        assertEquals("failed no_service:4", outcome(4, 4))
        assertEquals("failed radio_off:2", outcome(2))
        assertEquals("failed rejected:102", outcome(102))
        assertEquals("failed no_line:120", outcome(120))
        assertEquals("failed other:33", outcome(33))
        for (unclear in listOf(0, 1, 3, 30, 31, 100, 101, 111, 124, 138, 999)) {
            assertEquals("unknown other:$unclear", outcome(unclear))
            assertEquals("unknown other:$unclear", outcome(-1, 4, unclear))
        }
    }

    @Test fun `SmsManager throws, so nothing has gone out`() {
        radio.onSend = { throw IllegalStateException() }
        assertTrue(sender.take(item("a")))
        assertEquals(listOf("a accepted null", "a failed other"), reports())
        radio.onSend = {}
        sender.take(item("a"))
        assertEquals(1, radio.calls.size)
        assertTrue("it holds up nobody", sender.take(item("b")))
        assertEquals(2, radio.calls.size)
    }

    @Test fun `too old`() = refused("expired", item("a", expired = true))
    @Test fun `no permission to send`() { radio.mayS = false; refused("no_permission", item("a")) }
    @Test fun `no permission to read the SIMs`() { radio.sims = null; refused("no_permission", item("a")) }
    @Test fun `the SIM was taken out`() { radio.sims = listOf(HONG_KONG); refused("no_line", item("a")) }
    @Test fun `no SIM at all`() { radio.sims = emptyList(); refused("no_line", item("a")) }
    @Test fun `not a number`() = refused("bad_number", item("a", to = "BANK"))
    @Test fun `a carrier code`() = refused("bad_number", item("a", to = "*#06#"))
    @Test fun `an emergency number`() = refused("emergency_number", item("a", to = "+86 110"))
    @Test fun `short for Hong Kong`() = refused("short_number", item("a", to = "10086", sub = 2))
    @Test fun `short for the mainland`() = refused("short_number", item("a", to = "10661234", sub = 1))
    @Test fun `more parts than Android sends unasked`() = refused("limit", item("a", text = "字".repeat(67 * 26)))

    @Test fun `10086 is no short number on the mainland`() {
        sender.take(item("a", to = "10086"))
        assertEquals(1, radio.calls.size)
    }

    @Test fun `right after a restart it waits for the SIM`() {
        radio.sims = emptyList()
        sinceBoot = 3 * MINUTE - 1
        assertFalse(sender.take(item("a")))
        assertEquals(emptyList<String>(), reports())
        radio.sims = listOf(CHINA_MOBILE)
        assertTrue(sender.take(item("a")))
        assertEquals(1, radio.calls.size)
    }

    @Test fun `one after the other`() {
        sender.take(item("a", text = "字".repeat(100)))
        assertFalse(sender.take(item("b")))
        store.result("a", 0, -1)
        assertFalse("one part is still open", sender.take(item("b")))
        store.result("a", 1, 4)
        assertTrue(sender.take(item("b")))
        assertFalse(sender.take(item("c")))
        time += 2 * MINUTE + 1
        assertTrue("after 2 minutes nobody waits any more", sender.take(item("c")))
        assertEquals(listOf("a", "b", "c"), radio.calls.map { it.id })
    }

    @Test fun `a clock that is set back does not block sending`() {
        sender.take(item("a"))
        time -= 24 * 60 * MINUTE
        assertTrue(sender.take(item("b")))
        store.sweep()
        assertEquals(listOf("a accepted null", "b accepted null", "a unknown no_result"), reports())
    }

    /** Sends and gets the result at once. */
    private fun send(id: String, parts: Int): Boolean {
        val before = radio.calls.size
        if (!sender.take(item(id, text = "字".repeat(67 * parts)))) return false
        if (radio.calls.size > before) repeat(parts) { store.result(id, it, -1) }
        return true
    }

    @Test fun `at most 25 parts a minute`() {
        assertTrue(send("a", 15))
        assertFalse(send("b", 11))
        assertTrue(send("c", 10))
        assertFalse(send("d", 2))
        time += MINUTE + 1
        assertTrue(send("b", 11))
        assertEquals(listOf("a", "c", "b"), radio.calls.map { it.id })
    }

    @Test fun `limits per hour and per day`() {
        var sent = 0
        fun fill(prefix: String): Int {
            var n = 0
            while (true) {
                time += MINUTE + 1
                val before = radio.calls.size
                assertTrue(send("$prefix$n", 5))
                if (radio.calls.size == before) return n
                n++
                sent += 5
            }
        }
        assertEquals(15, fill("a")) // 75 parts
        reports()
        sender.take(item("more"))
        assertEquals(listOf("more failed limit"), reports())
        repeat(3) { time += 60 * MINUTE; fill("$it-") }
        assertEquals("the day", 240, sent)
        time += 24 * 60 * MINUTE
        assertTrue(send("tomorrow", 1))
        assertEquals("tomorrow", radio.calls.last().id)
    }

    @Test fun `a result for an SMS nobody knows`() {
        assertFalse(store.result("x", 0, -1))
        assertEquals(emptyList<String>(), reports())
        sender.take(item("a"))
        store.clear()
        assertFalse("the phone was unpaired in between", store.result("a", 0, -1))
        assertEquals(emptyList<String>(), reports())
    }
}
