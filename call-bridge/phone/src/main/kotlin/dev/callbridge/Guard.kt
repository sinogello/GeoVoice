package dev.callbridge

import android.net.LocalServerSocket
import android.os.SystemClock
import android.system.Os
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import kotlin.concurrent.thread
import kotlin.system.exitProcess

/**
 * A second process, one for each call. Android gives Java code no way to act on SIGTERM, let alone on SIGKILL or a
 * crash in native code. But the pipe to this process closes however the daemon dies, and then this one ends the call
 * and puts the phone's audio back.
 *
 * It cannot help when adbd stops: init kills everything that was ever started over adb, this process too. Then the
 * [Journal] is left, for the next start.
 */
object Guard {
    const val LOCK = "dev.callbridge.guard"
    private const val LIMIT_MS = 3 * 3600_000L      // somebody at the phone may talk for long while our call is on hold

    /** `Guard <journal>` */
    @JvmStatic
    fun main(args: Array<String>) {
        Log.out = System.err        // stdout is the pipe to the daemon
        runCatching { Os.setsid() }
        val lock = takeLock(LOCK, 3_000) ?: exitProcess(3)
        val context = ShellContext.create()
        println("ready")
        val left = Leftover.read(System.`in`.bufferedReader())
        if (left != null) {
            Log.line("拨号程序中途没了，看护程序来收尾")
            val awake = context.stayAwake("guard")
            val phone = PhoneCall { context }
            val over = Journal(File(args[0])).settle(left, phone, LIMIT_MS, SystemClock::elapsedRealtime, restore = context::putBack)
            Log.line(if (over) "收尾完成" else "电话一直没有挂断")
            awake?.release()
        }
        lock.close()
        exitProcess(0)
    }

    /** Abstract sockets vanish with their process, so a crash cannot leave a stale lock. Null if it stays taken. */
    fun takeLock(name: String, patienceMs: Long): LocalServerSocket? {
        val start = SystemClock.elapsedRealtime()
        while (true) {
            try {
                return LocalServerSocket(name)
            } catch (e: IOException) {
                if (SystemClock.elapsedRealtime() - start >= patienceMs) return null
                Thread.sleep(200)
            }
        }
    }
}

/** What a call that was cut short may have left behind: itself, the phone's microphone, and a phone without a sound. */
class Leftover(val line: Line?, val micMuted: Boolean?, val silenced: Boolean) {
    /** For later than right after the call: ours may have ended by itself since, and the one that is on now be somebody else's. */
    fun recheck(phone: Phone) =
        if (line != null && phone.hasEnded(line) == true) Leftover(null, micMuted, silenced) else this

    companion object {
        /** The note about a call that is just about to be dialled. */
        fun dial(line: Line) = "dial ${line.dialedAt} ${line.slot}" + stale(line)

        /** The same about one that rings, and that Android is about to be asked to answer. */
        fun answer(line: Line) = "answer ${line.dialedAt} ${line.slot}" + stale(line)

        /** The note about the line as it is now. */
        fun note(line: Line) = "line" + (line.seenAt?.let { " seen $it" } ?: "") +
            listOf("taken" to line.taken, "beside" to line.beside, "doubt" to line.doubt, "stuck" to line.stuck)
                .filter { it.second }.joinToString("") { " " + it.first } +
            (line.backBy?.let { " back $it" } ?: "") + stale(line)

        /** [Line.stale], for each slot `slot/foreground/background`. */
        private fun stale(line: Line) = line.stale.map { (slot, s) -> " $slot/${s.foreground}/${s.background}" }.joinToString("")

        /** Follows the notes about one call until they stop. Null if the last word is `done`. */
        fun read(notes: BufferedReader): Leftover? {
            var line: Line? = null
            var mic: Boolean? = null
            var silenced = false
            while (true) {
                val note = try { notes.readLine() } catch (e: IOException) { null } ?: break
                val words = note.split(' ')
                val value = words.getOrNull(1)
                val stale = words.map { it.split('/').mapNotNull(String::toIntOrNull) }.filter { it.size == 3 }.associate { (slot, f, b) -> slot to Slot(f, b) }
                when (words[0]) {
                    "dial", "answer" -> line = value?.toLongOrNull()?.let {
                        Line(it, slot = words.getOrNull(2)?.toIntOrNull(), stale = stale, incoming = words[0] == "answer")
                    }
                    "line" -> {
                        fun time(name: String) = words.getOrNull(words.indexOf(name) + 1)?.toLongOrNull()
                        line = line?.copy(
                            seenAt = time("seen"), taken = "taken" in words, doubt = "doubt" in words, stuck = "stuck" in words, backBy = time("back"),
                            beside = "beside" in words, stale = stale,
                        )
                    }
                    "over" -> line = null
                    "mic" -> mic = value == "true"
                    "silenced" -> silenced = true
                    "restored" -> { mic = null; silenced = false }
                    "done" -> return null
                }
            }
            return Leftover(line, mic, silenced)
        }
    }
}

/**
 * The same notes on disk. Whatever ends both processes, or the phone, the next daemon finds here what is still to be put
 * right. The first line names the call and the boot: the clock starts again with each one, and no call survives it.
 */
class Journal(private val file: File, private val boot: String = bootId()) {
    val path: String get() = file.path

    fun begin(callId: String) = write("call $callId $boot", append = false)
    fun add(note: String) = write(note, append = true)
    fun end() { file.delete() }

    /**
     * The id of the call that has not been brought to its end here, and what is left of it, if anything. The call itself is
     * forgotten after [Limits.CALL_MS]: it is most likely over, and its place may have been taken by somebody else's.
     */
    fun unfinished(now: Long): Pair<String, Leftover?>? {
        val lines = try { file.readLines() } catch (e: IOException) { return null }
        val (word, callId, itsBoot) = lines.firstOrNull()?.split(' ')?.takeIf { it.size == 3 } ?: return null
        if (word != "call") return null
        val left = Leftover.read(lines.drop(1).joinToString("\n").reader().buffered())
        val alive = left?.line?.takeIf { itsBoot == boot && now - it.dialedAt in 0 until Limits.CALL_MS }
        return callId to left?.let { Leftover(alive, it.micMuted, it.silenced) }
    }

    /**
     * Ends the call that is left and has the audio put back, once, as soon as our call does not need it any more. Blocks until
     * that is done, or for [limitMs]: then the call is still on, and this returns false. It stays noted for the next daemon, but
     * see [unfinished] for how long.
     */
    fun settle(
        left: Leftover, phone: Phone, limitMs: Long, now: () -> Long, pause: (Long) -> Unit = Thread::sleep,
        restore: (micMuted: Boolean?, silenced: Boolean) -> Unit,
    ): Boolean {
        var restored = false
        fun giveBack() {
            if (restored) return
            restored = true
            try {
                restore(left.micMuted, left.silenced)
                add("restored")
            } catch (e: RuntimeException) {
                Log.line("手机的声音没有还原：${e.javaClass.simpleName}")
            }
        }
        if (left.line == null) giveBack()
        else if (!phone.endCall(left.line, limitMs, now, pause, ::giveBack)) return false
        add("done")
        return true
    }

    private fun write(line: String, append: Boolean) = try {
        FileOutputStream(file, append).use {
            it.write("$line\n".toByteArray())
            it.fd.sync()
        }
    } catch (e: IOException) {
        Log.line("记录写不进去：${e.javaClass.simpleName}")     // the guard still has it
    }

    private companion object {
        fun bootId() = try { File("/proc/sys/kernel/random/boot_id").readText().trim() } catch (e: IOException) { "unknown" }
    }
}

/** The daemon's end. CLASSPATH is inherited, so the guard runs from the same APK. */
class GuardProcess(private val journal: Journal) : GuardLink {
    private val process = ProcessBuilder("/system/bin/app_process", "/", "dev.callbridge.Guard", journal.path)
        .redirectError(ProcessBuilder.Redirect.INHERIT).start()

    @Volatile override var ready = false
        private set

    init {
        thread(isDaemon = true, name = "guard") {
            try {
                val out = process.inputStream.bufferedReader()
                ready = out.readLine() == "ready"
                while (out.readLine() != null) { /* until it exits */ }
            } catch (e: IOException) {
                // the same as an exit
            }
            ready = false
            process.waitFor()
        }
    }

    override fun tell(note: String): Boolean {
        journal.add(note)
        return try {
            process.outputStream.apply { write("$note\n".toByteArray()) }.flush()
            true
        } catch (e: IOException) {
            Log.line("看护程序不在了")
            false
        }
    }
}
