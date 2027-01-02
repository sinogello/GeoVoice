package dev.smsrelay

import android.content.Context

/** App configuration, kept in private SharedPreferences (excluded from backups, see data_extraction_rules.xml). */
class Settings(context: Context) : Sharing.Kept, SimChoice.Kept {
    private val prefs = context.applicationContext.getSharedPreferences("config", Context.MODE_PRIVATE)

    var token: String
        get() = prefs.getString("token", "").orEmpty()
        set(v) = prefs.edit().putString("token", v.trim()).apply()

    var chatId: String
        get() = prefs.getString("chat_id", "").orEmpty()
        set(v) = prefs.edit().putString("chat_id", v.trim()).apply()

    /** Press "mark as read" on the SMS app's notification after a successful forward; needs notification access. */
    var markRead: Boolean
        get() = prefs.getBoolean("mark_read", false)
        set(v) = prefs.edit().putBoolean("mark_read", v).apply()

    val isConfigured: Boolean get() = token.isNotBlank() && chatId.isNotBlank()

    fun telegram(): TelegramApi = TelegramApi(token)

    // For the server these are written with commit(): a receiver may be all there is of the process, and it ends right after.

    /** Whether SMS go to Telegram. The owner switches it here or on the page. */
    var enabled: Boolean
        get() = prefs.getBoolean("enabled", true)
        set(v) {
            prefs.edit().putBoolean("enabled", v).commit()
        }

    /** The same, or null if no bot is set up: then there is nothing to switch. */
    val telegramOn: Boolean? get() = enabled.takeIf { isConfigured }

    /** The owner's server, or null. Address and token are one value, so that a token never goes to another address. */
    var pairing: Pairing?
        get() = prefs.getString("pairing", null)?.split(' ', limit = 2)?.let { (token, address) -> Pairing(address, token) }
        set(v) {
            prefs.edit().putString("pairing", v?.let { "${it.token} ${it.address}" }).commit()
        }

    /** The server does not know the token of [pairing] any more. */
    var rejected: Boolean
        get() = pairing?.let { it.token == prefs.getString("rejected", null) } == true
        set(v) {
            prefs.edit().putString("rejected", if (v) pairing?.token else null).commit()
        }

    /** The same as [pairing], but null if the server does not know this phone any more. */
    override val server: Pairing? get() = pairing.takeUnless { rejected }

    override var sharing: Boolean
        get() = prefs.getBoolean("sharing", false)
        set(v) {
            prefs.edit().putBoolean("sharing", v).commit()
        }

    override var shareRoaming: Boolean
        get() = prefs.getBoolean("share_roaming", false)
        set(v) {
            prefs.edit().putBoolean("share_roaming", v).commit()
        }

    override var shareOpened: Long
        get() = prefs.getLong("share_opened", 0)
        set(v) {
            prefs.edit().putLong("share_opened", v).commit()
        }

    override var shareTold: Long
        get() = prefs.getLong("share_told", 0)
        set(v) {
            prefs.edit().putLong("share_told", v).commit()
        }

    override var shareOffered: Boolean?
        get() = if (prefs.contains("share_offered")) prefs.getBoolean("share_offered", false) else null
        set(v) = prefs.edit().apply { if (v == null) remove("share_offered") else putBoolean("share_offered", v) }.apply()

    override var shareUsed: Sharing.Used
        get() = Sharing.Used(prefs.getString("share_day", "").orEmpty(), prefs.getLong("share_used", 0))
        set(v) = prefs.edit().putString("share_day", v.day).putLong("share_used", v.bytes).apply()

    override var simChosen: Chosen
        get() = prefs.getString("sim_chosen", null)?.split(' ')?.let { (id, state, why) -> Chosen(id.toLong(), state, why.ifEmpty { null }) } ?: Chosen()
        set(v) {
            prefs.edit().putString("sim_chosen", "${v.id} ${v.state} ${v.why.orEmpty()}").commit()
        }

    /** The owner has switched calls on, see [Calls]. */
    var calls: Boolean
        get() = prefs.getBoolean("calls", false)
        set(v) {
            prefs.edit().putBoolean("calls", v).commit()
        }

    /** By this the phone's own debugging service knows the app: [dev.smsrelay.adb.AdbKey.saved]. */
    var adbKey: String?
        get() = prefs.getString("adb_key", null)
        set(v) {
            prefs.edit().putString("adb_key", v).commit()
        }

    /** What had to be changed in the phone's settings for calls, with the values from before. "null" is one that was not set. */
    var changedForCalls: Map<String, String>
        get() = prefs.getStringSet("changed_for_calls", null).orEmpty().associate { it.substringBefore('=') to it.substringAfter('=') }
        set(v) {
            prefs.edit().putStringSet("changed_for_calls", v.map { "${it.key}=${it.value}" }.toSet()).commit()
        }

    /** Wireless debugging is on for calls only, or the phone may still switch it on for them. So it has to go off again, even if this process ends first. */
    var wirelessForCalls: Boolean
        get() = prefs.getBoolean("wireless_for_calls", false)
        set(v) {
            prefs.edit().putBoolean("wireless_for_calls", v).commit()
        }

    /** The phone did not allow all of that, so calls will not come back by themselves when it has been restarted. */
    var callsNeedHelp: Boolean
        get() = prefs.getBoolean("calls_need_help", false)
        set(v) {
            prefs.edit().putBoolean("calls_need_help", v).commit()
        }

    /** See [CallState.Running.asks]. */
    var callsAsk: Boolean
        get() = prefs.getBoolean("calls_ask", false)
        set(v) {
            prefs.edit().putBoolean("calls_ask", v).commit()
        }

    /** Android's count of restarts when the call program was last there. -1: not since the owner has asked for it. */
    var callsBoot: Int
        get() = prefs.getInt("calls_boot", -1)
        set(v) {
            prefs.edit().putInt("calls_boot", v).commit()
        }

    /** When the process last died of an exception. */
    var crashedAt: Long
        get() = prefs.getLong("crashed_at", 0)
        set(v) {
            prefs.edit().putLong("crashed_at", v).commit()
        }

    /** After a crash the part for the server keeps quiet until then, see [App]. Null: it need not. */
    val quietUntil: Long?
        get() = crashedAt.takeIf { System.currentTimeMillis() - it in 0 until QUIET_MS }?.plus(QUIET_MS)

    private companion object {
        const val QUIET_MS = 2 * 3_600_000L
    }
}
