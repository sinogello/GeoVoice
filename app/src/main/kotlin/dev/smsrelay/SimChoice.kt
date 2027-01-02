package dev.smsrelay

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.TelephonyNetworkSpecifier
import android.os.PowerManager
import android.os.SystemClock
import android.telephony.TelephonyManager
import dev.callbridge.SimSwitch
import dev.smsrelay.share.MobileNetwork
import dev.smsrelay.share.ShareTrouble
import dev.smsrelay.share.says
import org.json.JSONObject
import kotlin.concurrent.thread

/** Which SIM the owner wants for mobile data, as chosen on the page. [id] goes up each time, [sim] is its subscription id. */
data class Choice(val id: Long, val sim: Int)

/** What has become of it: `chosen` in PROTOCOL.md. [id]: 0 if there has never been one. [why]: with [FAILED], a word. */
data class Chosen(val id: Long = 0, val state: String = DONE, val why: String? = null) {
    companion object {
        const val GOING = "going"
        const val DONE = "done"
        const val FAILED = "failed"
    }
}

/**
 * Has the phone use another SIM for mobile data, when the owner has chosen one on the page: "Choosing the SIM" in PROTOCOL.md. The call program does it. This
 * here sees to it that it only stays like that if the server can be reached over the new one.
 */
class SimChoice(private val kept: Kept, private val phone: Phone) {

    interface Kept {
        /** The owner wants to share. */
        val sharing: Boolean

        /** Also while the SIM roams. */
        val shareRoaming: Boolean

        /** On disk, so that no choice is carried out twice, and one that this process has not survived is not forgotten. */
        var simChosen: Chosen
    }

    interface Phone {
        /** Mobile data is switched off, or flight mode is on. */
        fun mobileOff(): Boolean
        fun roams(sim: Int): Boolean

        /** Whether this SIM may use data while it roams, as set in the phone's settings. */
        fun mayRoam(sim: Int): Boolean

        /** Has the phone take it, for a trial. Null: it has. Else why not, in a word. */
        fun use(sim: Int): String?

        /** Tries to get an answer from the server over the mobile network of this SIM, for a minute. Null: there was one. Else why not, in a word. */
        fun reach(sim: Int): String?

        /** Whether the trial is over for good, or the phone goes back. False: there is none any more. */
        fun end(keep: Boolean): Boolean

        /** Does it on a thread of its own, with the phone awake. */
        fun begin(block: () -> Unit)

        /** Has the next request go out at once. */
        fun tellServer()
    }

    @Volatile private var chosen = kept.simChosen.let {
        // The call program has gone back by itself, or is about to.
        if (it.state == Chosen.GOING) it.copy(state = Chosen.FAILED, why = CRASHED).also { kept.simChosen = it } else it
    }

    /** `chosen` in PROTOCOL.md. */
    fun json(): JSONObject = chosen.let { JSONObject().put("id", it.id).put("state", it.state).put("why", it.why ?: JSONObject.NULL) }

    /** On the thread of the loop, so nothing in here waits. The server says it again until it has heard that this has begun. */
    @Synchronized
    fun take(choice: Choice?) {
        if (choice == null || choice.id <= chosen.id || chosen.state == Chosen.GOING) return
        say(Chosen(choice.id, Chosen.GOING))
        phone.begin {
            val why = try {
                carryOut(choice.sim)
            } catch (_: Throwable) {
                phone.end(keep = false)
                CRASHED
            }
            ended(choice.id, why)
        }
    }

    /** The phone belongs to another server now, or to none. */
    @Synchronized
    fun forget() {
        chosen = Chosen()
        kept.simChosen = chosen
    }

    @Synchronized
    private fun ended(id: Long, why: String?) {
        if (chosen.id == id) say(Chosen(id, if (why == null) Chosen.DONE else Chosen.FAILED, why))
    }

    private fun say(what: Chosen) {
        kept.simChosen = what
        chosen = what
        phone.tellServer()
    }

    /** Null: the phone uses this SIM now, and that stays. */
    private fun carryOut(sim: Int): String? {
        if (!kept.sharing) return "off"
        if (phone.mobileOff()) return ShareTrouble.NO_MOBILE.word
        if (phone.roams(sim)) {
            if (!kept.shareRoaming) return ShareTrouble.ROAMING.word
            if (!phone.mayRoam(sim)) return "no_roaming"
        }
        phone.use(sim)?.let { return it }
        val why = phone.reach(sim)
        val stays = phone.end(keep = why == null)
        return why ?: if (stays) null else CRASHED
    }

    private class ThisPhone(private val context: Context) : Phone {
        private val networks = context.getSystemService(ConnectivityManager::class.java)
        private val awake = context.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "smsrelay:sim").apply { setReferenceCounted(false) }

        private fun telephony(sim: Int) = context.getSystemService(TelephonyManager::class.java).createForSubscriptionId(sim)

        override fun mobileOff() = MobileNetwork(context, networks).isOff()
        override fun roams(sim: Int) = telephony(sim).isNetworkRoaming

        @SuppressLint("MissingPermission") // ACCESS_NETWORK_STATE is enough, and nobody can take that away
        override fun mayRoam(sim: Int) = telephony(sim).isDataRoamingEnabled

        override fun use(sim: Int): String? = Calls.get(context).let {
            when (it.useSim(sim, GOES_BACK_S)) {
                SimSwitch.DONE -> null
                SimSwitch.IN_CALL -> "in_call"
                SimSwitch.NO_SIM -> "no_sim"
                SimSwitch.DENIED -> "denied"
                else -> it.state.word ?: Trouble.FAILED.word // there is no program, or for a moment still that of the last version
            }
        }

        override fun end(keep: Boolean) = Calls.get(context).endSim(keep)

        override fun reach(sim: Int): String? {
            val watch = Watch()
            // Only the SIM for mobile data has such a network for an app. So there is none before the phone has really taken it.
            val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(TelephonyNetworkSpecifier.Builder().setSubscriptionId(sim).build()).build()
            networks.requestNetwork(request, watch)
            try {
                val end = SystemClock.elapsedRealtime() + PATIENCE_MS
                var why = ShareTrouble.NO_SIGNAL
                while (true) {
                    watch.network?.let { why = ask(it) ?: return null }
                    if (why == ShareTrouble.VPN || SystemClock.elapsedRealtime() >= end) return why.word
                    Thread.sleep(1_000)
                }
            } finally {
                networks.unregisterNetworkCallback(watch)
            }
        }

        /** Null: the server has answered. */
        private fun ask(network: Network) = try {
            ServerApi(checkNotNull(Settings(context).pairing).address, network = network).look()
            null
        } catch (e: Exception) {
            // Android says EPERM for a network that is gone as well, and that has nothing to do with a VPN.
            if (e.says("EPERM") && networks.getNetworkCapabilities(network) != null) ShareTrouble.VPN else ShareTrouble.BLOCKED
        }

        override fun begin(block: () -> Unit) {
            awake.acquire(GOES_BACK_S * 1_000L)
            thread(name = "sim") {
                Web.attempt(block)
                awake.release()
            }
        }

        override fun tellServer() = Web.ifPaired(context) { wake() }
    }

    private class Watch : ConnectivityManager.NetworkCallback() {
        @Volatile var network: Network? = null
            private set

        override fun onAvailable(network: Network) {
            this.network = network
        }

        override fun onLost(network: Network) {
            if (this.network == network) this.network = null
        }
    }

    companion object {
        private val CRASHED = ShareTrouble.CRASHED.word

        /** For the server to answer. The last try can take half a minute longer. */
        private const val PATIENCE_MS = 60_000L

        /** If nobody has said by then whether the new SIM works, because this process is gone, the call program goes back by itself. */
        private const val GOES_BACK_S = 120

        private var instance: SimChoice? = null

        @Synchronized
        fun get(context: Context) = instance ?: SimChoice(Settings(context), ThisPhone(context.applicationContext)).also { instance = it }
    }
}
