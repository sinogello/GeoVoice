package dev.smsrelay

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** The last few forwarding attempts (sender + status only, never the SMS text), shown in the app. */
object ForwardLog {
    data class Entry(val id: String, val time: Long, val from: String, val status: String)

    private const val MAX_ENTRIES = 30
    private const val KEY = "entries"
    private val lock = Any()

    fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences("forward_log", Context.MODE_PRIVATE)

    fun add(context: Context, id: String?, from: String, status: String) = synchronized(lock) {
        val entry = Entry(id ?: UUID.randomUUID().toString(), System.currentTimeMillis(), from, status)
        write(context, (listOf(entry) + read(context)).take(MAX_ENTRIES))
    }

    fun update(context: Context, id: String, status: String) = synchronized(lock) {
        write(context, read(context).map { if (it.id == id) it.copy(status = status) else it })
    }

    fun entries(context: Context): List<Entry> = synchronized(lock) { read(context) }

    fun clear(context: Context) = synchronized(lock) { prefs(context).edit().remove(KEY).apply() }

    /** Nothing has got through to Telegram since an SMS that is more than 10 minutes old. [entries] are newest first. */
    fun failing(entries: List<Entry>, now: Long): Boolean = entries
        .takeWhile { !it.status.startsWith("已发送") }
        .any { !it.status.startsWith("未转发") && now - it.time > 10 * 60_000 }

    private fun read(context: Context): List<Entry> {
        val arr = try {
            JSONArray(prefs(context).getString(KEY, "[]"))
        } catch (_: Exception) {
            JSONArray()
        }
        return (0 until arr.length()).mapNotNull { i ->
            arr.optJSONObject(i)?.let {
                Entry(it.optString("id"), it.optLong("time"), it.optString("from"), it.optString("status"))
            }
        }
    }

    private fun write(context: Context, entries: List<Entry>) {
        val arr = JSONArray()
        entries.forEach {
            arr.put(JSONObject().put("id", it.id).put("time", it.time).put("from", it.from).put("status", it.status))
        }
        prefs(context).edit().putString(KEY, arr.toString()).apply()
    }
}
