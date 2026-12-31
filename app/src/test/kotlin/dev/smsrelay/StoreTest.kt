package dev.smsrelay

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** No SMS that arrived is lost on the way to the server. */
class StoreTest {
    @get:Rule val folder = TemporaryFolder()
    private val db by lazy { JdbcDb(folder.newFile("web.db")) }
    private val store by lazy { Store(db, 1) { 1_800_000_000_000L } }

    @After fun close() = db.close()

    private fun sms(text: String, sub: Int = 1, slot: Int = 0) = IncomingSms("95588", text, 1000, sub, slot, 900)
    private fun first(count: Int = 20, bytes: Int = 100_000) = store.first(count, bytes)
    private fun texts() = first(2000, 10_000_000).map { JSONObject(it.body).optString("text", "status") }

    @Test fun `an SMS as the server gets it`() {
        store.received(sms("您的验证码为 123456\n@example.com #123456"))
        val event = JSONObject(first().single().body)
        assertTrue(Regex("[0-9a-f-]{36}").matches(event.remove("id") as String))
        assertEquals(
            mapOf(
                "type" to "sms.received", "from" to "95588", "text" to "您的验证码为 123456\n@example.com #123456",
                "at" to 1000, "sentAt" to 900, "sub" to 1, "slot" to 0,
            ),
            event.asMap(),
        )
        store.received(IncomingSms("x", "y", 1000, -1, -1))
        val unknown = JSONObject(first()[1].body)
        listOf("sub", "slot", "sentAt").forEach { assertTrue(unknown.has(it) && unknown.isNull(it)) }
    }

    @Test fun `a confirmation deletes only what was confirmed`() {
        store.received(sms("a"))
        val job = first()
        val service = first()
        store.confirm(job)
        store.received(sms("b"))
        store.confirm(service)
        assertEquals(listOf("b"), texts())
    }

    @Test fun `at most 20 events and so many bytes, but at least one`() {
        repeat(30) { store.received(sms("$it")) }
        assertEquals(20, first().size)
        assertEquals(1, first(bytes = 10).size)
        val two = first(count = 2).sumOf { it.body.toByteArray().size + 1 }
        assertEquals(2, first(bytes = two).size)
        assertEquals(1, first(bytes = two - 1).size)
    }

    @Test fun `with more than 1000 events the oldest SMS go, and nothing else`() {
        store.refuse("status", "expired")
        repeat(1001) { store.received(sms("$it")) }
        assertEquals(listOf("status") + (2..1000).map { "$it" }, texts())
        assertEquals(Store.Counts(999, 0, 2), store.counts())
        store.clear()
        assertEquals(Store.Counts(0, 0, 0), store.counts())
    }

    @Test fun `one that is set aside does not hold up the others, and is not forgotten`() {
        listOf("a", "b").forEach { store.received(sms(it)) }
        store.setAside(first().first())
        assertEquals(listOf("b"), texts())
        assertEquals(Store.Counts(1, 1, 0), store.counts())
        store.retryRefused()
        assertEquals(listOf("a", "b"), texts())
    }

    @Test fun `a report that is set aside is not made again each time the server asks`() {
        store.refuse("x", "expired")
        store.setAside(first().single())
        repeat(3) { store.reportAgain("x") }
        assertEquals(emptyList<String>(), texts())
        store.retryRefused()
        assertEquals(listOf("status"), texts())
    }
}
