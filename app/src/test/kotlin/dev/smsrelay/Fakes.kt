package dev.smsrelay

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import java.io.File
import java.sql.DriverManager
import java.sql.ResultSet
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.TimeUnit.SECONDS

/** The same SQL as on the phone, in a real file. A second one on the same file stands for the process after it was killed. */
class JdbcDb(private val file: File) : Db {
    private val connection = DriverManager.getConnection("jdbc:sqlite:$file")
    private var depth = 0

    /** Every statement fails, as with a full disk. */
    @Volatile var broken = false

    init {
        if (file.length() == 0L) Store.TABLES.forEach { exec(it) }
    }

    @Synchronized
    override fun exec(sql: String, vararg args: Any?) {
        check(!broken) { "disk full" }
        connection.prepareStatement(sql).use { statement ->
            args.forEachIndexed { i, arg -> statement.setObject(i + 1, arg) }
            statement.execute()
        }
    }

    @Synchronized
    override fun <T> query(sql: String, vararg args: Any?, read: (Db.Row) -> T): List<T> {
        check(!broken) { "disk full" }
        return connection.prepareStatement(sql).use { statement ->
            args.forEachIndexed { i, arg -> statement.setString(i + 1, arg.toString()) } // like Android's rawQuery
            val rows = statement.executeQuery()
            buildList { while (rows.next()) add(read(JdbcRow(rows))) }
        }
    }

    @Synchronized
    override fun <T> transaction(block: () -> T): T {
        if (depth++ == 0) connection.autoCommit = false
        var ok = false
        try {
            return block().also { ok = true }
        } finally {
            if (--depth == 0) {
                if (ok) connection.commit() else connection.rollback()
                connection.autoCommit = true
            }
        }
    }

    fun close() = connection.close()

    private class JdbcRow(private val rows: ResultSet) : Db.Row {
        override fun long(column: Int) = rows.getLong(column + 1)
        override fun text(column: Int): String? = rows.getString(column + 1)
    }
}

val CHINA_MOBILE = Line(1, 0, "中国移动", "卡一", "+8613800138000", "cn")
val HONG_KONG = Line(2, 1, "HK Mobile", "卡二", "+85291234567", "hk")

class FakeRadio : Radio {
    data class Call(val id: String, val sub: Int, val to: String, val parts: List<String>)

    val calls = CopyOnWriteArrayList<Call>()
    var mayS = true
    var sims: List<Line>? = listOf(CHINA_MOBILE, HONG_KONG)
    var onSend: () -> Unit = {}

    override fun allowed() = mayS
    override fun lines() = sims
    override fun split(sub: Int, text: String) = if (text.length <= 70) listOf(text) else text.chunked(67)
    override fun send(id: String, sub: Int, to: String, parts: List<String>) {
        calls += Call(id, sub, to, parts)
        onSend()
    }
}

/** A server whose answers the test gives, one by one, as late as it likes. */
class FakeServer {
    class Request(val token: String?, val body: JSONObject) {
        val answer = CompletableFuture<MockResponse>()
        val wait get() = body.getInt("wait")
        val events get() = body.getJSONArray("events").let { all -> (0 until all.length()).map { all.getJSONObject(it) } }
        val texts get() = events.map { it.optString("text") }
        val states get() = events.map { "${it.optString("state")} ${it.opt("error")}" }
        val telegram: Any get() = body.getJSONObject("phone").get("telegram")
        val share: String get() = body.getJSONObject("phone").getString("share")

        /** [telegram]: what the owner has switched on the page. [share]: what the phone is to do about sharing. */
        fun send(vararg items: JSONObject, telegram: Boolean? = null, share: ShareWish? = null) = raw(
            JSONObject().put("send", JSONArray(items.toList())).putOpt("telegram", telegram)
                .putOpt("share", share?.let { JSONObject().put("open", it.open).put("key", it.key) }).toString(),
        )
        fun raw(text: String, code: Int = 200) = answer.complete(MockResponse().setResponseCode(code).setBody(text))
        fun code(code: Int) = raw("", code)
        fun hangUp() = answer.complete(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
    }

    private val requests = LinkedBlockingQueue<Request>()
    private val all = CopyOnWriteArrayList<Request>()
    @Volatile private var closed = false

    /** What it says when it is asked whether it is a GeoVoice at all, and who has asked. */
    @Volatile var look: () -> MockResponse = { MockResponse().setBody("ok") }
    val looks = LinkedBlockingQueue<RecordedRequest>()

    private val web = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/healthz") return look().also { looks += request }
                val seen = Request(request.getHeader("Authorization"), JSONObject(request.body.readUtf8()))
                all += seen
                requests += seen
                if (closed) seen.code(500)
                return seen.answer.get()
            }
        }
        start()
    }
    val address = "http://localhost:${web.port}"

    fun next(): Request = requests.poll(5, SECONDS).also { assertNotNull("no request came", it) }
    fun quiet(ms: Long = 150) = assertNull("a request came", requests.poll(ms, MILLISECONDS))
    fun close() {
        closed = true
        all.forEach { it.code(500) }
        web.shutdown()
    }

    companion object {
        fun item(id: String, to: String = "13800138001", text: String = "hello", sub: Int = 1, expired: Boolean = false): JSONObject =
            JSONObject().put("id", id).put("sub", sub).put("to", to).put("text", text).put("expired", expired)
    }
}

/** The phone around the loop. Its time stands still until the test moves it, and then the alarm rings. */
class FakeHost(address: String) : Loop.Host {
    lateinit var loop: Loop
    private val alarms = LinkedBlockingQueue<Long>()
    val rejected = CopyOnWriteArrayList<Pairing>()
    val uploaded = CopyOnWriteArrayList<Store.Event>()
    val ended = LinkedBlockingQueue<Boolean>()

    @Volatile var time = 1_000_000L
    @Volatile var paired: Pairing? = Pairing(address, "device.secret")
    @Volatile var awake = false

    /** The switch in the app. Null: no bot is set up. */
    @Volatile var telegram: Boolean? = true

    /** What happens right after the page has moved it. */
    @Volatile var onSwitch: () -> Unit = {}

    /** What the phone says about sharing. Here it is only a word. */
    @Volatile var share = "idle"

    /** What the server has said about that, and what happens right after it. */
    val wishes = CopyOnWriteArrayList<ShareWish?>()
    @Volatile var onWish: (ShareWish?) -> Unit = {}

    override fun now() = time
    override fun pairing() = paired
    override fun wanted() = paired != null && paired !in rejected
    override fun phone(): JSONObject = JSONObject().put("model", "Test").put("telegram", telegram ?: JSONObject.NULL).put("share", share)
    override fun alarm(ms: Long) { alarms += ms }
    override fun stayAwake(on: Boolean) { awake = on }
    override fun rejected(pairing: Pairing) { rejected += pairing }
    override fun moved(to: Pairing) { paired = to }
    override fun switchTelegram(on: Boolean) {
        telegram = on
        onSwitch()
    }
    override fun share(wish: ShareWish?) {
        wishes += wish
        onWish(wish)
    }
    override fun uploaded(events: List<Store.Event>) { uploaded += events }
    override fun ended() { ended += true }

    fun advance(ms: Long) {
        time += ms
        loop.onAlarm()
    }

    /** Waits until the loop has set an alarm for [ms]. */
    fun sleepsFor(ms: Long) {
        val seen = mutableListOf<Long>()
        while (true) {
            val next = alarms.poll(5, SECONDS) ?: throw AssertionError("no alarm for $ms, only $seen")
            if (next == ms) return
            seen += next
        }
    }

    /** The pause that the loop makes now, and lets it pass. */
    fun pause(ms: Long) {
        sleepsFor(ms)
        eventually(false) { awake }
        advance(ms)
    }
}

fun JSONObject.asMap(): Map<String, Any?> = keys().asSequence().associateWith { key -> get(key).let { (it as? JSONObject)?.asMap() ?: it } }

fun <T> eventually(expected: T, actual: () -> T) {
    val end = System.nanoTime() + SECONDS.toNanos(5)
    while (actual() != expected && System.nanoTime() < end) Thread.sleep(2)
    assertEquals(expected, actual())
}
