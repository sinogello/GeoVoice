package dev.smsrelay

import dev.smsrelay.CallState.Down
import dev.smsrelay.adb.NotPaired
import java.io.IOException

/** What takes the phone's own debugging service, as a computer would use it: above all one attempt to start the call program. */
class CallStarter(private val host: Host) {
    interface Host {
        fun onWifi(): Boolean

        /** Whether wireless debugging is on. May take some seconds. */
        fun debugging(): Boolean

        /** Switches it. False if the phone does not let the app do that. */
        fun debug(on: Boolean): Boolean

        /** Where the debugging service answers. Null if it does not within [ms]. */
        fun port(ms: Long): Int?

        /** Whether it still answers there, although it has just been switched off. */
        fun answers(port: Int): Boolean

        /** Takes away what the phone asks about this Wi-Fi, if it still does. Works only while the program runs. */
        fun closeQuestion()

        /** Has calls.sh do [verb], and returns what it says. */
        fun calls(port: Int, verb: String): String

        /** The phone's settings that are not as they were, with the values from before. */
        fun changed(was: Map<String, String>)

        /** The program has been started. [refused]: what the phone did not allow. [asks]: see [CallState.Running]. */
        fun prepared(refused: List<String>, asks: Boolean)

        /** Waits for the program to say hello. False if it does not. */
        fun hello(): Boolean
    }

    /**
     * Returns what is in the way, or null: it runs. [again]: it has run before, so the phone has to be as it was left then.
     * [switchOff]: if wireless debugging is on already, that is only because of this. Blocks.
     */
    fun start(again: Boolean, switchOff: Boolean): Down? {
        if (!host.onWifi()) return Down(Trouble.NO_WIFI)
        val wasOn = host.debugging()
        if (!wasOn && !host.debug(true)) return Down(Trouble.DEBUGGING_OFF)
        var stays = wasOn && !switchOff
        var port: Int? = null
        try {
            port = host.port(START_MS)
            if (port == null) {
                stays = false // The owner may have closed the phone's question about this Wi-Fi. It asks again once it has been off and on.
                return Down(Trouble.NO_PORT)
            }
            val said = lines(host.calls(port, if (again) "again" else "start"))
            val refused = said.filter { it.startsWith("denied ") }.map { it.removePrefix("denied ") }
            // Whatever follows: on some phones the service starts anew with the first change, and that breaks it off.
            host.changed(said.mapNotNull(WAS::matchEntire).associate { it.groupValues[1] to it.groupValues[2] } - refused.toSet())
            when (val last = said.lastOrNull { !it.startsWith("was ") && !it.startsWith("denied ") && it != ASKS }) {
                "started" -> host.prepared(refused, asks = ASKS in said)
                "busy" -> return Down(Trouble.BUSY)
                "off" -> return Down(Trouble.SWITCHED_OFF)
                else -> return Down(Trouble.FAILED, last)
            }
            return if (host.hello()) null else Down(Trouble.FAILED, host.calls(port, "status").trim().lines().last().replace(TIME, ""))
        } catch (_: NotPaired) {
            stays = wasOn // the owner needs it for pairing again
            return Down(Trouble.NOT_PAIRED)
        } catch (e: IOException) {
            return Down(Trouble.FAILED, "手机的调试服务没有回应（${e.javaClass.simpleName}）")
        } finally {
            if (!stays) off(port)
        }
    }

    /**
     * For when the program runs. Has the phone ask its owner once more whether wireless debugging is all right in this Wi-Fi, and gives them a minute.
     * Returns whether it is still going to ask the next time. [switchOff]: as above. Blocks.
     */
    fun asks(switchOff: Boolean): Boolean {
        if (!host.onWifi()) return true
        val wasOn = host.debugging()
        if (wasOn) host.debug(false) // else it does not ask
        if (!host.debug(true)) return true
        var port: Int? = null
        try {
            port = host.port(ANSWER_MS)
            return port == null || ASKS in lines(host.calls(port, ASKS))
        } catch (_: IOException) {
            return true
        } finally {
            if (!wasOn || switchOff || port == null) off(port)
            if (port == null) host.closeQuestion() // else a late answer would switch it on, and nobody would notice
        }
    }

    /**
     * Makes sure that it is off. If the owner answers the phone's question only after the app has given up, Android 17 starts the service with the
     * switch off, and then off is no change. It has to go on once more, and that makes the phone ask again.
     */
    private fun off(port: Int?) {
        if (!host.debug(false) || port == null || !host.answers(port)) return
        host.debug(true)
        host.debug(false)
        host.closeQuestion()
    }

    private fun lines(said: String) = said.lines().map(String::trim).filter(String::isNotEmpty)

    private companion object {
        const val START_MS = 20_000L
        const val ANSWER_MS = 60_000L

        /** What calls.sh says if the phone is going to ask, and the verb that has it say only that. */
        const val ASKS = "asks"

        /** What calls.sh changes. Nothing else is noted: another app may have answered in place of the phone, and the app puts back what it has noted. */
        val WAS = Regex("was (adb_enabled|adb_allowed_connection_time) (\\S+)")

        val TIME = Regex("^[0-9]{2}-[0-9]{2} [0-9:.]+ ") // before each line of the program's log
    }
}
