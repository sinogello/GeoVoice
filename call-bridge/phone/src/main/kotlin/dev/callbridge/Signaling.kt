package dev.callbridge

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** The connection to the server, which it keeps up by itself. The callbacks come from its own threads. */
class Signaling(
    url: HttpUrl,
    token: String,
    private val inCall: () -> Boolean,
    private val onUp: () -> Unit,
    private val onDown: () -> Unit,
    private val onText: (String) -> Unit,
    private val secondMs: Long = 1_000,     // the tests are in a hurry
) {
    private val request = Request.Builder().url(url).header("Authorization", "Bearer $token").build()
    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS).pingInterval(15, TimeUnit.SECONDS).build()
    private val timer = Executors.newSingleThreadScheduledExecutor { Thread(it, "signaling").apply { isDaemon = true } }

    private var socket: WebSocket? = null
    private var openedAt: Long? = null
    private var failures = 0

    /** Null if it is connected, else why it is not, for the owner. */
    @Volatile var problem: String? = CONNECTING
        private set

    @Synchronized fun connect() {
        socket = client.newWebSocket(request, Listener())
    }

    /** False if there is no connection. */
    @Synchronized fun send(text: String) = openedAt != null && socket?.send(text) == true

    @Synchronized private fun opened(ws: WebSocket) {
        if (ws !== socket) return
        openedAt = System.nanoTime()
        problem = null
        Log.line("已连接服务器")
        onUp()
    }

    @Synchronized private fun lost(ws: WebSocket, why: String, patient: Boolean) {
        if (ws !== socket) return
        socket = null
        openedAt?.let {
            if (System.nanoTime() - it > TimeUnit.MILLISECONDS.toNanos(10 * secondMs)) failures = 0
            onDown()
        }
        openedAt = null
        val wait = if (patient) LONGEST_S else delay(failures)
        failures++
        if (why != problem) Log.line("$why。会自动重试")
        problem = why
        pause(wait, 0, patient)
    }

    /** All in seconds. It looks every time whether somebody has begun to call: a call ends if this takes 30 s, and one that rings has to be told. */
    @Synchronized private fun pause(total: Long, waited: Long, patient: Boolean) {
        if (waited >= total || !patient && waited >= HURRIED_S && inCall()) connect()
        else timer.schedule({ pause(total, waited + 1, patient) }, secondMs, TimeUnit.MILLISECONDS)
    }

    private inner class Listener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) = opened(webSocket)
        override fun onMessage(webSocket: WebSocket, text: String) {
            if (synchronized(this@Signaling) { webSocket === socket }) onText(text)
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
            // 4000: another connection of this phone has taken over. Coming back at once would only throw that one out again.
            lost(webSocket, "服务器关闭了连接（$code）", patient = code == 4000)
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = when (val code = response?.code) {
            null, 101 -> lost(webSocket, "连不上服务器（${t.javaClass.simpleName}）", patient = false)
            // Not that the phone has been removed: the app hears of that by itself, and ends this program.
            401, 403 -> lost(webSocket, "服务器不让拨号程序连接，可能是服务器还没有更新", patient = true)
            else -> lost(webSocket, "服务器回应了 $code", patient = false)
        }
    }

    companion object {
        const val CONNECTING = "正在连接服务器"
        const val LONGEST_S = 30L
        private const val HURRIED_S = 3

        /**
         * Where the phones connect to. [server]: its public address, or the whole one of the WebSocket. Throws if it is none, or if the
         * token would travel unencrypted.
         */
        fun url(server: String): HttpUrl {
            val url = server.trim().replaceFirst(Regex("^ws(?=s?://)"), "http").toHttpUrl()
            require(url.isHttps || url.host in setOf("localhost", "127.0.0.1"))
            return if (url.encodedPath == "/") url.newBuilder().encodedPath("/ws/phone").build() else url
        }

        /** 1, 2, 4, 8, 16, 30, 30, ... seconds. */
        fun delay(failures: Int) = minOf(1L shl minOf(failures, 5), LONGEST_S)
    }
}
