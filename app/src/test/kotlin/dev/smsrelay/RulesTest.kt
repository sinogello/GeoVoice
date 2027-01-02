package dev.smsrelay

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.json.JSONException
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit.SECONDS
import kotlin.concurrent.thread

class ServerApiTest {
    private fun with(vararg answers: MockResponse, block: (MockWebServer, String) -> Unit) = MockWebServer().use { server ->
        answers.forEach(server::enqueue)
        server.start()
        block(server, "http://localhost:${server.port}")
    }

    @Test fun `pairs`() = with(MockResponse().setBody("ok"), MockResponse().setBody("""{"token":"id.secret"}""")) { server, address ->
        assertEquals("id.secret", ServerApi(address).pair("12345678", "ab", JSONObject().put("model", "Test")))
        assertEquals("GET /healthz HTTP/1.1", server.takeRequest().requestLine)
        val request = server.takeRequest()
        assertEquals("POST /device/pair HTTP/1.1", request.requestLine)
        assertNull(request.getHeader("Authorization"))
        assertEquals("close", request.getHeader("Connection"))
        assertEquals(mapOf("code" to "12345678", "phoneId" to "ab", "phone" to mapOf("model" to "Test")), JSONObject(request.body.readUtf8()).asMap())
    }

    @Test fun `tells a stranger neither the code nor the numbers of the phone`() = with(MockResponse().setBody("<html>")) { server, address ->
        val e = assertThrows(ServerException::class.java) { ServerApi(address).pair("12345678", "ab", JSONObject().put("model", "Test")) }
        assertEquals("这个地址上没有 GeoVoice。", ServerStatus.pairingFailed(e))
        assertEquals(1, server.requestCount)
        assertEquals(0, server.takeRequest().bodySize)
    }

    @Test fun `syncs`() = with(
        MockResponse().setBody("""{"send":[{"id":"a","sub":3,"to":"10086","text":"你好","expired":false},{"id":"b","sub":null,"to":null,"text":null}]}"""),
    ) { server, address ->
        var waited = 0
        val answer = ServerApi(address, "id.secret").sync(0, JSONObject(), listOf("""{"id":"1"}""")) { waited++ }
        assertEquals(listOf(Item("a", 3, "10086", "你好", false), Item("b", -1, "", "", true)), answer.send)
        assertNull(answer.telegram)
        assertEquals(1, waited)
        val request = server.takeRequest()
        assertEquals("POST /device/sync HTTP/1.1", request.requestLine)
        assertEquals("Bearer id.secret", request.getHeader("Authorization"))
        assertEquals("""[{"id":"1"}]""", JSONObject(request.body.readUtf8()).getJSONArray("events").toString())
    }

    @Test fun `switches Telegram only if the server says how`() {
        for ((said, wanted) in listOf("true" to true, "false" to false, "null" to null, "1" to null, "\"false\"" to null)) {
            with(MockResponse().setBody("""{"send":[],"telegram":$said}""")) { _, address ->
                assertEquals(said, wanted, ServerApi(address, "id.secret").sync(0, JSONObject(), emptyList()) {}.telegram)
            }
        }
    }

    @Test fun `what the server says about sharing`() {
        val nobody = Client(0, "") // nobody has this id, so this is never shown
        val wishes = listOf(
            """, "share":{}""" to ShareWish(),
            """, "share":{"open":1800000000123,"key":"k-_1","added":[{"id":7,"name":"MacBook"},{"id":9,"name":"iPad"}]}""" to
                ShareWish(1_800_000_000_123, "k-_1", listOf(Client(7, "MacBook"), Client(9, "iPad"))),
            "" to null,
            """, "share":null""" to null,
            """, "share":true""" to null,
            """, "share":[]""" to null,
            """, "share":{"open":null,"key":null,"added":null}""" to ShareWish(),
            """, "share":{"open":"5","key":5,"added":{}}""" to ShareWish(),
            """, "share":{"open":5,"added":[7,null,"x",{},{"id":"8"},{"id":9,"name":null}]}""" to ShareWish(5, "", listOf(nobody, nobody, Client(9, ""))),
            """, "share":{"choose":{"id":1800000000123,"sub":5}}""" to ShareWish(choose = Choice(1_800_000_000_123, 5)),
            """, "share":{"choose":null}""" to ShareWish(),
            """, "share":{"choose":5}""" to ShareWish(),
            """, "share":{"choose":{"id":"7","sub":null}}""" to ShareWish(choose = Choice(0, -1)), // no id is as low as that, so this is never carried out
        )
        for ((said, wish) in wishes) with(MockResponse().setBody("""{"send":[]$said}""")) { _, address ->
            assertEquals(said, wish, ServerApi(address, "id.secret").sync(0, JSONObject(), emptyList()) {}.share)
        }
    }

    @Test fun `follows nobody elsewhere with the token`() = with(
        MockResponse().setResponseCode(307).setHeader("Location", "/elsewhere"), MockResponse().setBody("""{"send":[]}"""),
    ) { server, address ->
        try {
            ServerApi(address, "id.secret").sync(0, JSONObject(), emptyList()) {}
            fail()
        } catch (e: ServerException) {
            assertEquals(307, e.code)
        }
        assertEquals(1, server.requestCount)
    }

    @Test fun `can be cut while it waits, and before it has begun`() = with(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) { server, address ->
        val api = ServerApi(address, "id.secret")
        thread {
            server.takeRequest()
            api.cut()
        }
        val began = System.nanoTime()
        try {
            api.sync(240, JSONObject(), emptyList()) {}
            fail()
        } catch (_: IOException) {
        }
        assertTrue(System.nanoTime() - began < SECONDS.toNanos(5))

        val early = ServerApi(address, "id.secret").apply { cut() }
        try {
            early.sync(240, JSONObject(), emptyList()) {}
            fail()
        } catch (_: IOException) {
        }
        assertEquals("nothing went out", 1, server.requestCount)
    }

    @Test fun `addresses`() {
        fun becomes(address: String, vararg typed: String, debug: Boolean = false) =
            typed.forEach { assertEquals(it, address, ServerApi.address(it, localHttp = debug)) }
        becomes("https://203.0.113.7", " https://203.0.113.7/ ", "203.0.113.7", "203.0.113.7:443", "https://203.0.113.7:0443", "HTTPS：／／203。0。113.7：443")
        becomes("https://example.com:8443", "https://Example.com:8443", "example.com:8443//")
        becomes("https://example.com:80", "example.com:80")
        becomes("https://[2001:db8::1]:8443", "https://[2001:db8::1]:8443")
        becomes("http://localhost:8080", "http://localhost:8080", debug = true)
        becomes("http://localhost", "http://localhost:80/", debug = true)

        fun wrong(words: String, vararg typed: String, debug: Boolean = false) = typed.forEach {
            val said = assertThrows(it, IllegalArgumentException::class.java) { ServerApi.address(it, localHttp = debug) }.message!!
            assertTrue("$it: $said", said.startsWith(words))
        }
        wrong("还没有填写地址", "", " ", "https://", "https:///x")
        wrong("地址要以 https:// 开头", "http://203.0.113.7", "http://localhost:8080", "http://203.0.113.7/x", "ftp://a", "://a")
        wrong("地址要以 https:// 开头", "http://203.0.113.7", "http://localhost.example.com", debug = true)
        wrong("看不懂这个地址", "a b", "https://u@a", "a:", "a:0", "a:65536", "a:x", ":8443", "https:/203.0.113.7", "203.0.113")
        wrong("看不懂这个地址", "http://localhost:80@example.com", debug = true)
        wrong("地址后面不能再有别的，请去掉「/b」。", "https://a/b")
        wrong("地址后面不能再有别的，请去掉「/#sms」。", "https://a:8443/#sms")
        wrong("地址后面不能再有别的，请去掉「?b」。", "https://a?b")
    }
}

class RulesTest {
    @Test fun `numbers`() {
        assertEquals("+8613800138000", NumberRules.clean("\u202A+86 138-0013（8000）\u202C"))
        listOf("10086", "+85291234567", "110110").forEach { assertNull(it, NumberRules.refusal(it)) }
        listOf("", "12", "*100#", "1".repeat(21), "１３８００１３８０００", "BANK").forEach { assertEquals(it, "bad_number", NumberRules.refusal(it)) }
        listOf("110", "+86110", "0086120", "999", "12395").forEach { assertEquals(it, "emergency_number", NumberRules.refusal(it)) }
        assertTrue(NumberRules.isShort("10661234", "cn"))
        assertFalse(NumberRules.isShort("10086", "cn"))
        assertTrue(NumberRules.isShort("10086", "hk"))
        assertTrue("a SIM whose country is unknown", NumberRules.isShort("10086", ""))
        assertFalse(NumberRules.isShort("123456", "hk"))
    }

    @Test fun `Telegram is failing`() {
        val now = 100 * 60_000L
        fun failing(vararg log: Pair<Int, String>) =
            ForwardLog.failing(log.map { (minutes, status) -> ForwardLog.Entry("", now - minutes * 60_000L, "", status) }, now)
        assertFalse(failing())
        assertFalse(failing(1 to "排队中", 2 to "第 2 次发送失败，稍后重试：连接超时"))
        assertTrue(failing(1 to "排队中", 11 to "第 7 次发送失败，稍后重试：连接超时"))
        assertTrue(failing(11 to "排队中", 20 to "已发送"))
        assertFalse("one that got through later shows that it works", failing(1 to "已发送 · 已标记为已读", 11 to "失败：429"))
        assertFalse(failing(11 to "未转发：转发开关已关闭"))
    }

    @Test fun `what the owner reads`() {
        fun text(status: ServerStatus) = status.text(ZoneOffset.UTC)
        val counts = Store.Counts(3, 0, 0)
        assertTrue(text(ServerStatus()).startsWith("还没有连接"))
        val paired = ServerStatus(paired = true)
        assertEquals("正在连接", text(paired))
        assertEquals("✅ 已连接", text(paired.copy(connected = true)))
        assertEquals(
            "⚠️ 连不上：服务器出错（HTTP 502），会自动重试\n还有 3 条短信没有传到网页",
            text(paired.copy(problem = ServerException(502), counts = counts)),
        )
        assertEquals("⚠️ 配对已失效，请在网页上重新添加这台手机", text(paired.copy(rejected = true, connected = true)))
        assertEquals("⚠️ 程序出过错，网页这部分先停到 02:30，这段时间收到的短信到时会补传", text(paired.copy(quietUntil = 150 * 60_000L)))
        assertEquals(
            "✅ 已连接\n⚠️ 有 1 条短信服务器不收，没有传到网页\n⚠️ 没上传的短信太多，最早的 2 条已经丢掉",
            text(paired.copy(connected = true, counts = Store.Counts(0, 1, 2))),
        )
        assertEquals("服务器没有回应", ServerStatus.why(SocketTimeoutException()))
        assertEquals("请检查手机的网络和地址", ServerStatus.why(ConnectException()))
        assertEquals("找不到服务器，请检查手机的网络和地址", ServerStatus.why(UnknownHostException()))
        assertEquals("看不懂服务器的回答", ServerStatus.why(JSONException("secret")))
        assertTrue(ServerStatus.pairingFailed(ServerException(403)).startsWith("配对码不对"))
        assertEquals("连不上：服务器没有回应。", ServerStatus.movingFailed(SocketTimeoutException()))
    }
}
