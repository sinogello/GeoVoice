package dev.smsrelay.share

import android.net.Network
import android.os.Bundle

// What the two processes of the app say to each other about sharing mobile data: an Order to `:share`, a Report from there. The words are those in PROTOCOL.md.

enum class ShareState(val word: String) {
    IDLE("idle"), STARTING("starting"), READY("ready"), FAILED("failed");

    companion object {
        fun of(word: String?) = entries.find { it.word == word } ?: IDLE
    }
}

/** Why it is [ShareState.FAILED]. */
enum class ShareTrouble(val word: String) {
    NO_MOBILE("no_mobile"), NO_SIGNAL("no_signal"), ROAMING("roaming"), VPN("vpn"), BLOCKED("blocked"), NO_SERVER("no_server"), CRASHED("crashed");

    companion object {
        fun of(word: String?) = entries.find { it.word == word }
    }
}

/** Be connected to the relay under this number. With a number that `:share` has already, something else in here is different. */
data class Order(
    /** Of the server: `https://host` or `https://host:port`. Only a debug build can have one with `http://localhost:port`, and then there is no TLS. */
    val address: String,
    val key: String,
    /** The number. */
    val open: Long,
    /** How often [server] has changed since that number came. */
    val count: Int,
    /** The way to the server: the best network that is no VPN. Null: there is none right now. */
    val server: Network?,
    /** That one is mobile data as well, so everything goes over the SIM twice. */
    val mobile: Boolean,
    /** The owner wants it while the SIM roams too. */
    val roaming: Boolean,
) {
    fun bundle() = Bundle().apply {
        putString("address", address)
        putString("key", key)
        putLong("open", open)
        putInt("count", count)
        putParcelable("server", server)
        putBoolean("mobile", mobile)
        putBoolean("roaming", roaming)
    }

    /** Without the key, which must not get into a log. */
    override fun toString() = "Order($open.$count, mobile=$mobile, roaming=$roaming)"

    companion object {
        @Suppress("DEPRECATION") // the other one is only there from Android 13 on
        fun of(bundle: Bundle) = Order(
            bundle.getString("address").orEmpty(), bundle.getString("key").orEmpty(), bundle.getLong("open"), bundle.getInt("count"),
            bundle.getParcelable("server"), bundle.getBoolean("mobile"), bundle.getBoolean("roaming"),
        )
    }
}

/** Comes whenever something in it is different, but while data flows not more than once a second. */
data class Report(
    /** The number of the order it is about. One about an earlier number is out of date, but what was [used] counts all the same. */
    val open: Long,
    val state: ShareState,
    val why: ShareTrouble? = null,
    /** From where the mobile data goes out, as the relay has seen it. "": not known. */
    val address: String = "",
    /** The subscription id of the SIM that it goes through. -1: not known. */
    val sim: Int = -1,
    /** Bytes since the last report. What goes over the SIM twice is counted twice. */
    val used: Long = 0,
    /** So many sites are open now. */
    val busy: Int = 0,
) {
    fun bundle() = Bundle().apply {
        putLong("open", open)
        putString("state", state.word)
        putString("why", why?.word)
        putString("address", address)
        putInt("sim", sim)
        putLong("used", used)
        putInt("busy", busy)
    }

    companion object {
        fun of(bundle: Bundle) = Report(
            bundle.getLong("open"), ShareState.of(bundle.getString("state")), ShareTrouble.of(bundle.getString("why")),
            bundle.getString("address").orEmpty(), bundle.getInt("sim", -1), bundle.getLong("used"), bundle.getInt("busy"),
        )
    }
}
