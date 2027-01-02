package dev.smsrelay

import android.net.Network
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.text.Normalizer

/** Where this phone belongs: the server's address and the token it knows this phone by. */
data class Pairing(val address: String, val token: String)

/** What the server wants: SMS to be sent, and Telegram switched on or off. Null: that stays as it is. [share] is null if it does not offer that. */
class Answer(val send: List<Item>, val telegram: Boolean?, val share: ShareWish?)

/** `share` in an answer, see "Waking the phone" in PROTOCOL.md. [open]: 0 if there is none. [added]: whom the owner has to hear of. */
data class ShareWish(val open: Long = 0, val key: String = "", val added: List<Client> = emptyList(), val choose: Choice? = null)

/** A device that may go online through this phone. */
data class Client(val id: Long, val name: String)

class ServerException(val code: Int) : IOException("HTTP $code")

/**
 * One request to the owner's server, see "Between app and server" in PROTOCOL.md. Another thread can cut it. [network]: the one it has to go through, or it fails.
 * Null: whichever the phone uses.
 */
class ServerApi(private val address: String, private val token: String? = null, private val network: Network? = null) {

    @Volatile private var wasCut = false
    @Volatile private var connection: HttpURLConnection? = null

    /**
     * Throws if there is no GeoVoice at this address. Comes first if somebody has just typed it: with a slip it is a stranger's, and the token, the code
     * and the numbers of this phone are not for them. None of that is in this request.
     */
    fun look() {
        val said = try {
            ask("/healthz", null, 0) {}
        } catch (e: ServerException) {
            if (e.code >= 500) throw e // it may only be out of order
            null
        }
        if (said != "ok") throw ServerException(404)
    }

    /** Returns the token. */
    fun pair(code: String, phoneId: String, phone: JSONObject): String {
        look()
        val body = JSONObject().put("code", code).put("phoneId", phoneId).put("phone", phone)
        return JSONObject(ask("/device/pair", body, 0) {}).getString("token")
    }

    /**
     * [wait]: seconds it may take until the server wants something.
     * [onWaiting] is called when the request is out and only the answer is missing.
     */
    fun sync(wait: Int, phone: JSONObject, events: List<String>, onWaiting: () -> Unit): Answer {
        val body = JSONObject().put("wait", wait).put("phone", phone).put("events", JSONArray(events.map { JSONObject(it) }))
        val answer = JSONObject(ask("/device/sync", body, wait, onWaiting))
        val send = answer.getJSONArray("send")
        val items = (0 until send.length()).mapNotNull { i ->
            val item = send.optJSONObject(i) ?: return@mapNotNull null
            // Not optString: Android's version turns a JSON null into the text "null".
            val id = (item.opt("id") as? String)?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            Item(
                id, item.optInt("sub", -1), item.opt("to") as? String ?: "", item.opt("text") as? String ?: "",
                item.optBoolean("expired", true),
            )
        }
        return Answer(items, answer.opt("telegram") as? Boolean, (answer.opt("share") as? JSONObject)?.let(::shareWish))
    }

    private fun shareWish(share: JSONObject): ShareWish {
        fun number(from: JSONObject, name: String) = (from.opt(name) as? Number)?.toLong() ?: 0
        val added = share.opt("added") as? JSONArray ?: JSONArray()
        return ShareWish(
            number(share, "open"), share.opt("key") as? String ?: "",
            (0 until added.length()).mapNotNull(added::optJSONObject).map { Client(number(it, "id"), it.opt("name") as? String ?: "") },
            (share.opt("choose") as? JSONObject)?.let { Choice(number(it, "id"), it.optInt("sub", -1)) },
        )
    }

    /** Ends the request from another thread. */
    fun cut() {
        wasCut = true
        connection?.disconnect()
    }

    /** Without a [body] the token stays here. */
    private fun ask(path: String, body: JSONObject?, wait: Int, onWaiting: () -> Unit): String {
        val bytes = body?.toString()?.toByteArray()
        val url = URL(address + path)
        val conn = (if (network == null) url.openConnection(Proxy.NO_PROXY) else network.openConnection(url, Proxy.NO_PROXY)) as HttpURLConnection
        connection = conn
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = (wait + 20) * 1000
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            // A connection that is kept may be dead without our knowing, and a request on it may be sent twice.
            conn.setRequestProperty("Connection", "close")
            if (bytes != null) {
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                if (token != null) conn.setRequestProperty("Authorization", "Bearer $token")
                conn.setFixedLengthStreamingMode(bytes.size)
            }
            stopIfCut()
            conn.connect()
            stopIfCut() // disconnect() does nothing before there is a connection
            // Without flush() Android keeps the end of it until the answer is asked for, and the phone may be asleep before that.
            if (bytes != null) conn.outputStream.use { it.write(bytes); it.flush() }
            onWaiting()
            val code = conn.responseCode
            if (code != 200) throw ServerException(code)
            return read(conn)
        } finally {
            conn.disconnect()
        }
    }

    private fun stopIfCut() {
        if (wasCut) throw IOException("cut")
    }

    private fun read(conn: HttpURLConnection): String = conn.inputStream.use { input ->
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            out.write(buffer, 0, n)
            if (out.size() > MAX_ANSWER) throw IOException("answer too long")
        }
        out.toString("UTF-8")
    }

    companion object {
        private const val MAX_ANSWER = 1_000_000

        /**
         * The address in the one form it is used in: scheme, host, and the port if it is not the usual one. Throws an
         * [IllegalArgumentException] that tells the owner what is wrong. Only https, because the token travels with every request.
         */
        fun address(typed: String, localHttp: Boolean): String {
            // A Chinese keyboard makes HTTPS：／／ of it, and 。 of the dots.
            val text = Normalizer.normalize(typed, Normalizer.Form.NFKC).replace('。', '.').trim().lowercase()
            val scheme = text.substringBefore("://", "https")
            val rest = text.substringAfter("://")
            val place = rest.takeWhile { it !in "/?#" }
            val behind = rest.removePrefix(place)
            require(place.isNotEmpty()) { "还没有填写地址。" }
            require(scheme == "https" || localHttp && scheme == "http" && place.substringBefore(':') == "localhost") {
                "地址要以 https:// 开头，不能用 http://，因为它不加密。"
            }
            val uri = try {
                URI("$scheme://$place")
            } catch (_: URISyntaxException) {
                null
            }
            require(uri?.host != null && uri.rawUserInfo == null && !place.endsWith(':') && (uri.port == -1 || uri.port in 1..65535)) {
                "看不懂这个地址。它应该像 https://203.0.113.7 或者 https://example.com:8443 这样。"
            }
            require(behind.all { it == '/' }) { "地址后面不能再有别的，请去掉「$behind」。" }
            val usual = if (scheme == "https") 443 else 80
            return "$scheme://${uri.host}" + if (uri.port == -1 || uri.port == usual) "" else ":${uri.port}"
        }
    }
}
