package dev.smsrelay

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SimChoiceTest {
    /** The disk. It outlasts the process. */
    private class Kept : SimChoice.Kept {
        override var sharing = true
        override var shareRoaming = false
        override var simChosen = Chosen()
    }

    /** A phone with two SIMs. What it has been asked to do stands in [did], in this order. */
    private class Phone : SimChoice.Phone {
        var off = false
        var roaming = setOf<Int>()
        var mayRoam = true
        var refuses: String? = null
        var answers: String? = null // null: the server answers over the new SIM
        var trial = false
        var onReach: () -> Unit = {}
        var onTell: () -> Unit = {}
        val did = ArrayList<String>()
        private var begun: (() -> Unit)? = null

        override fun mobileOff() = off
        override fun roams(sim: Int) = sim in roaming
        override fun mayRoam(sim: Int) = mayRoam
        override fun use(sim: Int): String? {
            did += "use $sim"
            trial = refuses == null
            return refuses
        }
        override fun reach(sim: Int): String? {
            did += "reach $sim"
            onReach()
            return answers
        }
        override fun end(keep: Boolean): Boolean {
            did += if (keep) "keep" else "back"
            return trial.also { trial = false }
        }
        override fun begin(block: () -> Unit) { begun = block }
        override fun tellServer() = onTell()

        /** The other thread. It has not done anything before. */
        fun run() = checkNotNull(begun).also { begun = null }.invoke()
        val idle get() = begun == null
    }

    private val kept = Kept()
    private val phone = Phone()
    private var choice = SimChoice(kept, phone)

    private fun said() = choice.json().run { Triple(getLong("id"), getString("state"), opt("why").takeIf { it != JSONObject.NULL }) }

    /** What the server hears in the end. */
    private fun chosen(id: Long, sim: Int = 5): Any? {
        phone.did.clear()
        choice.take(Choice(id, sim))
        phone.run()
        val (said, state, why) = said()
        assertEquals(id, said)
        assertEquals(if (why == null) "done" else "failed", state)
        return why
    }

    @Test fun `before the first one`() = assertEquals(Triple(0L, "done", null), said())

    @Test fun `it is noted, then the server hears that it has begun, and only then it begins`() {
        var told = 0
        phone.onTell = {
            told++
            assertEquals(Triple(7L, "going", null), said())
            assertEquals(Chosen(7, "going"), kept.simChosen)
            assertEquals(emptyList<String>(), phone.did)
        }
        choice.take(Choice(7, 5))
        assertEquals(1, told)
        phone.onTell = { told++ }
        phone.run()
        assertEquals(listOf("use 5", "reach 5", "keep"), phone.did)
        assertEquals(Triple(7L, "done", null), said())
        assertEquals(2, told)
    }

    @Test fun `if the server does not answer over the new SIM, the phone goes back`() {
        for (why in listOf("no_signal", "blocked", "vpn")) {
            phone.answers = why
            assertEquals(why, chosen(kept.simChosen.id + 1))
            assertEquals(listOf("use 5", "reach 5", "back"), phone.did)
        }
    }

    @Test fun `what speaks against it, before anything is changed`() {
        fun assertLeaves(why: String) {
            assertEquals(why, chosen(kept.simChosen.id + 1))
            assertEquals(emptyList<String>(), phone.did)
        }
        phone.roaming = setOf(5)
        assertLeaves("roaming")
        kept.shareRoaming = true
        phone.mayRoam = false
        assertLeaves("no_roaming")
        phone.mayRoam = true
        assertEquals(null, chosen(kept.simChosen.id + 1))
        kept.shareRoaming = false
        phone.mayRoam = false
        assertEquals("only the new one matters", null, chosen(kept.simChosen.id + 1, sim = 2))
        phone.roaming = emptySet()
        assertEquals(null, chosen(kept.simChosen.id + 1))
        phone.off = true
        assertLeaves("no_mobile")
        kept.sharing = false
        assertLeaves("off")
    }

    @Test fun `if it cannot be done there is nothing to try`() {
        for (why in listOf("in_call", "no_sim", "denied", "calls_off")) {
            phone.refuses = why
            assertEquals(why, chosen(kept.simChosen.id + 1))
            assertEquals(listOf("use 5"), phone.did)
        }
    }

    @Test fun `the call program has ended in the middle of it`() {
        phone.onReach = { phone.trial = false }
        assertEquals("it goes back by itself", "crashed", chosen(1))
    }

    @Test fun `whatever goes wrong, the phone goes back and the server hears of it`() {
        phone.onReach = { error("unheard of") }
        assertEquals("crashed", chosen(1))
        assertEquals(listOf("use 5", "reach 5", "back"), phone.did)
    }

    @Test fun `each one counts once, and only one at a time`() {
        choice.take(null)
        choice.take(Choice(0, 5)) // what no server says
        assertTrue(phone.idle)
        choice.take(Choice(7, 5))
        choice.take(Choice(7, 5)) // the answer after this one, it has not heard yet that it has begun
        choice.take(Choice(8, 2)) // it comes again
        phone.run()
        assertEquals(listOf("use 5", "reach 5", "keep"), phone.did)
        assertTrue(phone.idle)
        for (id in listOf(6L, 7L)) choice.take(Choice(id, 2))
        assertTrue(phone.idle)
        choice.take(Choice(8, 2))
        phone.run()
        assertEquals(8L, said().first)
    }

    @Test fun `this process has ended in the middle of it`() {
        choice.take(Choice(7, 5))
        choice = SimChoice(kept, phone)
        assertEquals(Triple(7L, "failed", "crashed"), said())
        choice.take(Choice(7, 5))
        choice = SimChoice(kept, phone)
        assertEquals("not once more", Triple(7L, "failed", "crashed"), said())
        assertEquals(null, chosen(8))
        choice = SimChoice(kept, phone)
        assertEquals("what has ended stays", Triple(8L, "done", null), said())
    }

    @Test fun `another server counts anew`() {
        chosen(7)
        choice.forget()
        assertEquals(Triple(0L, "done", null), said())
        assertEquals(Chosen(), kept.simChosen)
        choice.take(Choice(3, 5))
        choice.forget() // in the middle of it
        phone.run()
        assertEquals("the new one has not asked for it", 0L, said().first)
    }
}
