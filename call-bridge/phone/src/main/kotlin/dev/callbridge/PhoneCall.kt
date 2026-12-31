package dev.callbridge

import android.media.AudioManager
import android.os.SystemClock
import android.provider.CallLog
import java.io.IOException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** What became of the dial command: done, turned down so that nothing can come of it, or nobody knows. */
enum class Dial { SENT, REFUSED, UNCLEAR }

/** The telephony side. Every call blocks until it is done, for a few seconds at most. */
interface Phone {
    /** [line]: our call, if there is one, or the one that is being offered. Null if it could not be read. */
    fun state(line: Line? = null): PhoneState?
    /** The calls that rang at the last look. */
    fun rings(): List<Ring>
    /** Telecom says that there is no call, so nobody has to look. */
    fun nobodyRings()
    /** The calls that the last look showed. If the phone was idle all the same, they are none: [Line.stale]. [slot]: where ours goes out next. */
    fun stale(slot: Int): Map<Int, Slot>
    /** The SIMs that can make calls now. Null if that could not be read. */
    fun sims(): List<Sim>?
    /** [sim]: one that [sims] has just named. Null if there is none, or if they could not be read: then Android takes what it finds. */
    fun dial(number: String, sim: Sim?): Dial
    /** Asks Android to answer the call that rings. It does not say what becomes of that. */
    fun answer()
    /** The same with the call key, which does nothing to a call that is on. False if it did not get through. */
    fun pressCall(): Boolean
    /** The phone need not ring any more. The call goes on. */
    fun silence()
    /** Only when a call exists: without one the key switches the screen off. False if it did not get through. */
    fun pressEnd(): Boolean
    /** Has this call come to its end, long ago perhaps? Null if nobody knows. */
    fun hasEnded(line: Line): Boolean?
    /** Why a call that has come in does not ring any more, as a reason for `ended`. Null as long as nobody knows. */
    fun fate(line: Line): String?
    /** For the log: the system's own codes for how the last call has ended. */
    fun endCodes(): String
}

/** Through the shell tools, as proven in call-probe. Never log their output: it can contain the number. [context]: null for as long as there is none. */
class PhoneCall(private val context: () -> ShellContext?) : Phone {
    private val ghosts = Ghosts(SystemClock::elapsedRealtime)
    private val rings = Rings(SystemClock::elapsedRealtime)
    private var shown = emptyMap<Int, Slot>()
    private var codes = ""
    private var unread: String? = null      // why the SIMs could not be read the last time

    override fun state(line: Line?): PhoneState? {
        val dump = Shell.run("dumpsys", "-t", "3", "telephony.registry")?.text ?: return null
        shown = Dumps.slots(dump) ?: return null
        // Telephony can lose a call that rings as well, see [Ghosts], and the audio says nothing about one of those. But Telecom does.
        if (line?.rings == true && noCall()) shown = shown.mapValues { it.value.copy(ringing = 0) }
        rings.look(shown, Dumps.callers(dump), line)
        codes = Dumps.endCodes(dump)
        val mode = try { context()?.mode() ?: AudioManager.MODE_NORMAL } catch (e: RuntimeException) { null }     // the system process has died
        val late = mode == AudioManager.MODE_IN_CALL && line != null && SystemClock.elapsedRealtime() - line.dialedAt >= Line.LATE_MS
        val seen = PhoneState.of(shown, line, late)?.let { rings.own(it, line) } ?: return null
        if (mode == null) return seen
        // During a SIM call only Telecom can change the mode, and does so for a call in another app that it knows about. The modes
        // above these are for talking to an assistant. That is no call, and an app can keep such a mode long after it.
        val sim = mode == AudioManager.MODE_IN_CALL
        val app = seen.rings && context()?.appRingsFirst() == true ||
            if (simRings(mode, seen, line)) line?.seen != true && context()?.appTalks() == true
            else !sim && mode in AudioManager.MODE_RINGTONE..AudioManager.MODE_COMMUNICATION_REDIRECT
        return ghosts.without(seen.copy(app = app), callMode = sim || app)
    }

    private fun noCall() = try { within(1_000) { context()?.inCall() == false } } catch (e: Exception) { false }

    override fun rings() = rings.list
    override fun nobodyRings() = rings.forget()

    // Without one that is being dialled on that SIM: ours is about to look just like that.
    override fun stale(slot: Int) = shown.filter { (id, s) -> s.call != 0 && !(id == slot && s.outgoing) }

    override fun endCodes() = codes

    override fun sims(): List<Sim>? = try {
        within(2_000) { context()?.sims() }.also { unread = null }
    } catch (e: Exception) {
        val why = (e.cause ?: e).javaClass.simpleName
        if (why != unread) Log.line("读不到手机里的卡：$why")
        unread = why
        null
    }

    // Whoever rings can have been answered, declined or missed. Once we have answered, it is an answered call.
    override fun hasEnded(line: Line): Boolean? {
        val rows = callLog(line, "date", if (!line.incoming) "type=2" else if (line.rings) "type!=2" else "type=1") ?: return null
        return if ("Row: 0" in rows) true else if ("No result found" in rows) false else null
    }

    override fun fate(line: Line) = when (callLog(line, "type", "type!=2", "--sort", "date DESC")?.let(Dumps::callType)) {
        CallLog.Calls.REJECTED_TYPE -> "rejected"
        CallLog.Calls.MISSED_TYPE -> "missed"
        CallLog.Calls.INCOMING_TYPE, CallLog.Calls.ANSWERED_EXTERNALLY_TYPE -> "taken"
        else -> null
    }

    /**
     * The call log gets its entry only when a call is over, a moment later, with the time when it was made. One that has become
     * part of a conference over 4G gets none. If the same people have just tried before, that has an entry from the same seconds,
     * but it was written before this one rang.
     */
    private fun callLog(line: Line, column: String, which: String, vararg more: String): String? {
        val boot = System.currentTimeMillis() - SystemClock.elapsedRealtime()
        val own = if (line.incoming) " AND last_modified NOT BETWEEN 1 AND ${boot + line.dialedAt}" else ""
        return Shell.run(
            "content", "query", "--uri", "content://call_log/calls", "--projection", column,
            "--where", "$which AND date>=${boot + line.madeFrom} AND date<=${boot + line.madeBy}$own", *more,
        )?.text
    }

    override fun dial(number: String, sim: Sim?): Dial {
        if (sim != null) return dialFrom(sim, number)
        // Telecom by name: other apps can place calls too, Google Voice for one, and then Android would ask on the screen which to take.
        val result = Shell.run(
            "am", "start", "-p", "com.android.server.telecom", "-a", "android.intent.action.CALL", "-d", "tel:$number", timeoutMs = 10_000,
        )
        val outcome = when {
            result == null -> Dial.UNCLEAR
            "Error" in result.text || "SecurityException" in result.text -> Dial.REFUSED
            result.code != 0 || "Exception" in result.text -> Dial.UNCLEAR
            else -> Dial.SENT
        }
        if (outcome != Dial.SENT) Log.line("拨号命令失败（${outcome.name}），返回码 ${result?.code}")
        return outcome
    }

    /**
     * What the dialler app does. `am` cannot name a SIM, and it opens a window, while this is certain to work behind a lock screen.
     * Telecom says nothing about whether it can place the call, and if the SIM is gone it takes another one without a word, or asks
     * on the screen.
     */
    private fun dialFrom(sim: Sim, number: String): Dial = try {
        within(5_000) { context()!!.placeCall(number, sim) }
        Dial.SENT
    } catch (e: Exception) {
        val cause = e.cause ?: e
        val outcome = if (cause is SecurityException || cause is NoSuchElementException) Dial.REFUSED else Dial.UNCLEAR
        Log.line("拨号失败（${outcome.name}）：${cause.javaClass.simpleName}")
        outcome
    }

    override fun answer() = ask("接听命令", 3_000) { acceptCall() }
    override fun silence() = ask("关铃声的命令", 2_000) { silenceRinger() }

    private fun ask(what: String, ms: Long, call: ShellContext.() -> Unit) = try {
        within(ms) { context()!!.call() }
    } catch (e: Exception) {
        Log.line("${what}没有成功：${(e.cause ?: e).javaClass.simpleName}")
    }

    override fun pressEnd() = press("6", "挂断键")
    override fun pressCall() = press("5", "接听键")

    private fun press(key: String, name: String): Boolean {
        val ok = Shell.run("input", "keyevent", key)?.code == 0
        Log.line(if (ok) "按下了$name" else "${name}没有发出去")
        return ok
    }
}

/** A call into the system or into an app has no time limit of its own. What comes too late for this one can still get through. */
fun <T> within(ms: Long, call: () -> T): T {
    val task = FutureTask(call)
    thread(isDaemon = true, name = "system") { task.run() }
    return task.get(ms, TimeUnit.MILLISECONDS)
}

/**
 * As long as a SIM rings aloud, and for a moment after the answer, Telecom wants the audio [mode] for ringing. During a call that was
 * dialled here it does not: then this is a call in another app.
 */
fun simRings(mode: Int, p: PhoneState, line: Line?) = mode == AudioManager.MODE_RINGTONE && (line?.incoming ?: (p.ringing != 0))

/**
 * Ends a call without the executor: for the watchdog, after a crash and in the guard process.
 * Blocks until our call is over, or for [limitMs]: then it is still on, and this returns false.
 * [letGo]: our call does not need the phone's audio any more, because it is over, or because somebody at the phone has another
 * one. May be called more than once.
 */
fun Phone.endCall(
    line: Line, limitMs: Long, now: () -> Long, pause: (Long) -> Unit = Thread::sleep, letGo: () -> Unit = {},
): Boolean {
    val start = now()
    val machine = CallMachine(line = line, hasEnded = ::hasEnded).apply { end("error", start) }
    while (now() - start < limitMs) {
        if (machine.read(state(machine.line), now()) && !pressEnd()) machine.missed()
        if (machine.over || machine.handsOff) letGo()
        if (machine.over) return true
        pause(if (machine.urgent) 300 else 1_000)
    }
    return false
}

object Shell {
    class Result(val code: Int, val text: String)

    /** Null if the command could not be started or took too long. */
    fun run(vararg command: String, timeoutMs: Long = 4_000): Result? {
        val process = try {
            ProcessBuilder(*command).redirectErrorStream(true).start()
        } catch (e: IOException) {
            return null
        }
        process.outputStream.close()
        var text = ""
        val reader = thread(isDaemon = true, name = "shell") {
            text = try { process.inputStream.bufferedReader().readText() } catch (e: IOException) { "" }
        }
        if (!process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
            process.destroyForcibly()
            return null
        }
        reader.join(500)
        return Result(process.exitValue(), text)
    }
}
