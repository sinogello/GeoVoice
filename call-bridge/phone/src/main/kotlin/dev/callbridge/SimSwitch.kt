package dev.callbridge

import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/** What [SimSwitch] needs of the phone. Each SIM is known by its subscription id. */
interface DataPhone {
    /** Those that are in the phone and switched on. */
    fun activeSims(): List<Int>

    /** The one for mobile data. Below 0: there is none, or Android cannot say. */
    fun dataSim(): Int

    /** Whether mobile data is switched on for it. */
    fun dataOn(sim: Int): Boolean

    /** From now on this one is for mobile data, and that is switched on, as if the owner had chosen it in the phone's settings. Throws if Android does not let it. */
    fun useForData(sim: Int)
    fun inCall(): Boolean
}

/**
 * Has the phone use another SIM for mobile data, see "Choosing the SIM" in PROTOCOL.md. That is a trial at first: perhaps the new one has no data, and then
 * nobody can reach a phone without Wi-Fi any more. So it goes back unless the app says that it works, and nothing may keep it from that: neither the end of
 * the app nor that of this program, for which the trial is noted in [file]. [later] does something in so many milliseconds.
 */
class SimSwitch(
    private val phone: DataPhone, private val file: File, private val later: (Long, () -> Unit) -> Unit, private val pause: (Long) -> Unit = Thread::sleep,
) {
    /** [from]: the SIM from before. [tried]: the new one, and if there was no time to go back from an earlier one, that too. */
    private class Trial(val from: Int, val tried: Set<Int>) {
        var tries = 0 // to go back. 0: nobody has begun with that
    }

    private var trial: Trial? = null

    /** See IProgram.useSim. */
    @Synchronized
    fun use(sim: Int, ms: Long): Int {
        try {
            if (phone.inCall()) return IN_CALL
            val sims = phone.activeSims()
            if (sim !in sims) return NO_SIM
            // If the last trial is not over yet, that SIM is not proven to work either.
            val mine = Trial(trial?.from?.takeIf { it in sims } ?: phone.dataSim(), trial?.tried.orEmpty() + sim)
            check(mine.from in sims) // else there is nothing to go back to
            note(mine)
            trial = mine
            phone.useForData(sim)
            check(phone.dataSim() == sim)
            Log.line("换了上网的卡，先试一下")
            later(ms) { synchronized(this) { if (mine.tries == 0) back(mine) } }
            return DONE
        } catch (e: Exception) {
            Log.line("手机不让换上网的卡：${nameOf(e)}")
            trial?.let { back(it) }
            return DENIED
        }
    }

    /** See IProgram.endSim. */
    @Synchronized
    fun end(keep: Boolean): Boolean {
        val mine = trial ?: return false
        if (mine.tries > 0) return !keep // it is going back already
        if (keep) over("这张卡能上网，就用它") else back(mine)
        return true
    }

    /** For the start of this program: the last one may have ended in the middle of a trial. However long ago that was, nobody has ever said that the new SIM stays. */
    @Synchronized
    fun recover() {
        val note = try { file.readText() } catch (e: IOException) { return }
        val sims = note.trim().split(' ').map { it.toIntOrNull() ?: return over("上网的卡的记录看不懂，删掉") }
        back(Trial(sims[0], sims.drop(1).toSet()).also { trial = it })
    }

    /**
     * Before this program ends. Nobody may ever start it again, so this does not wait for the end of a call, but for some seconds to see that it is done. No look
     * counts before one second is over: until Android begins with what it has been told last, everything seems to be as it was before.
     */
    @Synchronized
    fun leave() {
        trial?.let { if (it.tries == 0) back(it, last = true) }
        repeat(3) {
            val mine = trial ?: return
            pause(1_000)
            back(mine, last = true)
        }
    }

    /**
     * Again and again, until Android itself says that the SIM from before is the one for mobile data and has it switched on. A SIM can drop out at any time.
     * Then Android takes another one or none, and switches mobile data on for neither. So if it is not the one that is being tried any more, that need not be
     * anybody's choice. Only one that this trial has nothing to do with is.
     */
    @Synchronized
    private fun back(mine: Trial, last: Boolean = false) {
        if (trial !== mine) return
        try {
            val sims = phone.activeSims()
            val now = phone.dataSim()
            if (now in sims && now != mine.from && now !in mine.tried) return over("上网的卡已经在手机上换成了别的，不换回去")
            // Not at the first time: Android switches mobile data on and off a moment later, and can still be busy with the way there.
            if (mine.tries > 0 && now == mine.from && phone.dataOn(now)) return over("换回了原来的卡")
            if (mine.from in sims && (last || !phone.inCall())) phone.useForData(mine.from)
        } catch (e: Exception) {
            if (mine.tries == 0) Log.line("还换不回原来的卡，会一直再试：${nameOf(e)}")
        }
        later(if (++mine.tries <= QUICK_TRIES) 5_000 else 60_000) { back(mine) }
    }

    private fun over(how: String) {
        Log.line(how)
        trial = null
        file.delete()
    }

    /** On the disk itself, for the case that the phone goes down. */
    private fun note(mine: Trial) = FileOutputStream(file).use {
        it.write((listOf(mine.from) + mine.tried).joinToString(" ").toByteArray())
        it.fd.sync()
    }

    companion object {
        // What useSim() answers. 0 is what a program says that does not know it yet.
        const val DONE = 1
        const val IN_CALL = 2
        const val NO_SIM = 3
        const val DENIED = 4

        private const val QUICK_TRIES = 12
        private fun nameOf(e: Exception) = (e.cause ?: e).javaClass.simpleName
    }
}
