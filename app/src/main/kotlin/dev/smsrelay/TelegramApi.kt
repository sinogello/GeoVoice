package dev.smsrelay

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException
import javax.net.ssl.SSLException

class TelegramException(
    val httpCode: Int,
    val description: String,
    /** Worth retrying later (rate limit / server error), as opposed to a configuration mistake. */
    val retryable: Boolean,
) : Exception(description) {

    fun friendlyMessage(): String {
        val d = description.lowercase()
        val hint = when {
            httpCode == 401 || httpCode == 404 -> "Bot Token 不对"
            "chat not found" in d -> "Chat ID 不对，或者还没在 Telegram 里给 bot 发过消息"
            "bot was blocked" in d -> "你在 Telegram 里屏蔽了这个 bot"
            "bot can't initiate" in d -> "需要先在 Telegram 里给 bot 发一条消息"
            httpCode == 409 -> "这个 bot 设置了 webhook，不能用 getUpdates，请手动填写 Chat ID"
            httpCode == 429 -> "发送太频繁，被 Telegram 限流"
            else -> null
        }
        return if (hint != null) "$hint（$httpCode $description）" else "$httpCode $description"
    }
}

object Errors {
    fun describe(e: Throwable): String = when (e) {
        is TelegramException -> e.friendlyMessage()
        is UnknownHostException -> "无法解析域名，请检查网络或 VPN"
        is SocketTimeoutException -> "连接超时，国内网络需要开 VPN"
        is ConnectException -> "连接失败：${e.message}"
        is SSLException -> "TLS 握手失败：${e.message}"
        is IllegalArgumentException -> e.message ?: "参数有误"
        else -> e.message ?: e.javaClass.simpleName
    }
}

/** Minimal Telegram Bot API client over HttpURLConnection. */
class TelegramApi(private val token: String) {

    data class Chat(val id: Long, val title: String, val username: String, val type: String) {
        fun label(): String {
            val name = title.ifBlank { "(无名称)" }
            val user = if (username.isNotBlank()) " @$username" else ""
            val kind = when (type) {
                "private" -> "私聊"
                "channel" -> "频道"
                else -> "群"
            }
            return "$name$user · $kind · $id"
        }
    }

    /** Returns the bot's @username; throws if the token is wrong. */
    fun getMe(): String = (call("getMe", emptyMap()) as JSONObject).optString("username")

    fun sendMessage(chatId: String, text: String) {
        call(
            "sendMessage",
            mapOf(
                "chat_id" to chatId,
                "text" to text,
                "link_preview_options" to """{"is_disabled":true}""",
            ),
        )
    }

    /** Chats that recently messaged the bot, newest first (for filling in the Chat ID). */
    fun recentChats(): List<Chat> {
        val updates = call("getUpdates", mapOf("limit" to "100", "timeout" to "0")) as JSONArray
        val chats = LinkedHashMap<Long, Chat>()
        for (i in 0 until updates.length()) {
            val u = updates.optJSONObject(i) ?: continue
            val holder = listOf("message", "edited_message", "channel_post", "my_chat_member")
                .firstNotNullOfOrNull { u.optJSONObject(it) } ?: continue
            val chat = holder.optJSONObject("chat") ?: continue
            val id = chat.optLong("id")
            val title = chat.optString("title").ifBlank {
                listOf(chat.optString("first_name"), chat.optString("last_name"))
                    .filter { it.isNotBlank() }.joinToString(" ")
            }
            chats.remove(id)
            chats[id] = Chat(id, title, chat.optString("username"), chat.optString("type"))
        }
        return chats.values.reversed()
    }

    private fun call(method: String, params: Map<String, String>): Any {
        if (token.isBlank()) throw IllegalArgumentException("Bot Token 为空")
        val url = URL("$BASE/bot$token/$method")
        // No app-level proxy: on a phone with a VPN app, the system VPN (or the HTTP proxy it
        // publishes) carries this request.
        val conn = url.openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=utf-8")
            val body = params.entries.joinToString("&") { enc(it.key) + "=" + enc(it.value) }
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }

            val code = conn.responseCode
            val raw = (if (code >= 400) conn.errorStream else conn.inputStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            val json = try {
                JSONObject(raw)
            } catch (_: JSONException) {
                null
            }
            if (code == 200 && json?.optBoolean("ok") == true) return json.get("result")

            val description = json?.optString("description")?.takeIf { it.isNotBlank() }
                ?: "非 Telegram 响应：${raw.take(120).replace('\n', ' ')}"
            throw TelegramException(code, redact(description), code == 429 || code >= 500)
        } catch (e: IOException) {
            // Never let the token leak into logs or UI through an exception message.
            val msg = e.message
            if (msg != null && token in msg) throw IOException(redact(msg), e.cause)
            throw e
        } finally {
            conn.disconnect()
        }
    }

    private fun redact(s: String) = s.replace(token, "<token>")

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    private companion object {
        const val BASE = "https://api.telegram.org"
    }
}
