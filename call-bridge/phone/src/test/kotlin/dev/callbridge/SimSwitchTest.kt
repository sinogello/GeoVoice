package dev.callbridge

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.PrintStream

class SimSwitchTest {
    /** Two SIMs, and the first one is for mobile data. It does what Android does. */
    private class Phone : DataPhone {
        var inside = listOf(2, 5)
        var data = 2
        var on = setOf(2)
        var calls = false
        var refusals = 0        // so often Android does not let it
        var halves = 0          // so often only the first of the two steps works
        var ignores = false     // it says nothing, and does nothing
        var away = false        // the part of it that knows about SIMs is not there
        val chosen = mutableListOf<Int>()
        private val soon = ArrayDeque<() -> Unit>()
        val isBusy get() = soon.isNotEmpty()

        override fun activeSims() = if (away) emptyList() else inside
        override fun dataSim() = if (away) -1 else data
        override fun dataOn(sim: Int) = !away && sim in on
        override fun inCall() = calls
        override fun useForData(sim: Int) {
            if (away || refusals-- > 0) throw SecurityException("no")
            chosen += sim
            if (ignores) return
            data = sim
            soon += { on = on.filter { it == data }.toSet() }
            if (halves-- > 0) throw IllegalStateException("gone")
            soon += { on += sim }
        }

        /** It switches mobile data on and off a moment later. */
        fun settle() {
            while (soon.isNotEmpty()) soon.removeFirst()()
        }

        /** [next]: which one it takes for data then. It switches nothing on for that. */
        fun dropOut(sim: Int, next: Int) {
            settle()
            inside -= sim
            data = next
        }

        /** The owner does it in the phone's settings. */
        fun choose(sim: Int) {
            settle()
            data = sim
            on = setOf(sim)
        }
    }

    @get:Rule val folder = TemporaryFolder()
    private val phone = Phone()
    private val file by lazy { File(folder.root, "data-sim") }
    private var time = 0L
    private val later = mutableListOf<Pair<Long, () -> Unit>>()
    private val log = ByteArrayOutputStream()
    private lateinit var sims: SimSwitch

    @Before fun begin() {
        Log.out = PrintStream(log, true)
        sims = program()
    }
    @After fun releaseLog() { Log.out = System.out }

    /** A new one on the same file stands for the program after it has died. What it had put off died with it. */
    private fun program(): SimSwitch {
        later.clear()
        return SimSwitch(phone, file, later = { ms, task -> later += time + ms to task }, pause = { if (it >= 1_000) phone.settle() }) // less can be too short
    }

    /** Lets time pass, and does what has been put off until then. */
    private fun pass(ms: Long) {
        phone.settle()
        val end = time + ms
        while (true) {
            val next = later.filter { it.first <= end }.minByOrNull { it.first } ?: break
            later -= next
            time = maxOf(time, next.first)
            next.second()
            phone.settle()
        }
        time = end
    }

    private fun assertUses(sim: Int) {
        phone.settle()
        assertEquals(sim to setOf(sim), phone.data to phone.on)
    }

    private fun assertRests(sim: Int) {
        pass(3_600_000)
        assertUses(sim)
        assertFalse("there is nothing left to go back to", file.exists())
        assertEquals("nor anything to do", 0, later.size)
        assertFalse(sims.end(keep = false))
        assertUses(sim)
    }

    @Test fun `the new SIM stays if the app says so`() {
        assertEquals(SimSwitch.DONE, sims.use(5, 120_000))
        assertUses(5)
        pass(119_000)
        assertTrue(sims.end(keep = true))
        assertRests(5)
        assertEquals(listOf(5), phone.chosen)
    }

    @Test fun `it goes back if the app says so, or says nothing`() {
        sims.use(5, 120_000)
        assertTrue(sims.end(keep = false))
        assertUses(2)
        assertRests(2)
        sims.use(5, 120_000)
        pass(119_999)
        assertUses(5)
        pass(1)
        assertUses(2)
        assertFalse("too late", sims.end(keep = true))
        assertTrue("but that is what happens", sims.end(keep = false))
        assertRests(2)
    }

    @Test fun `what an earlier trial has put off does not end a later one`() {
        sims.use(5, 120_000)
        sims.end(keep = true)
        pass(60_000)
        sims.use(2, 120_000)
        pass(60_000) // now the first one would be over
        assertUses(2)
        pass(60_000)
        assertUses(5)
    }

    @Test fun `a second trial in the middle of the first one goes back to where that began`() {
        phone.inside = listOf(2, 5, 7)
        sims.use(5, 120_000)
        pass(60_000)
        assertEquals(SimSwitch.DONE, sims.use(7, 120_000)) // the app has died in between
        pass(60_000)
        assertEquals("the first one's time is over, but not this one's", 7, phone.data)
        pass(60_000)
        assertRests(2)

        sims.use(5, 120_000)
        assertUses(5)
        phone.refusals = 2 // the second one does not begin, and the first one was nobody's choice
        assertEquals(SimSwitch.DENIED, sims.use(7, 120_000))
        sims = program()
        sims.recover()
        assertRests(2)

        sims.use(5, 120_000)
        phone.inside -= 2 // and if the one from before is gone, to the one that is there
        sims.use(7, 120_000)
        pass(120_000)
        assertRests(5)
    }

    @Test fun `the SIM that is in use already`() {
        assertEquals(SimSwitch.DONE, sims.use(2, 120_000))
        assertRests(2)
        sims.use(2, 120_000)
        assertTrue(sims.end(keep = true))
        assertRests(2)
    }

    @Test fun `nothing happens in a call, without such a SIM, or if it could not go back`() {
        phone.calls = true
        assertEquals(SimSwitch.IN_CALL, sims.use(5, 120_000))
        phone.calls = false
        assertEquals(SimSwitch.NO_SIM, sims.use(7, 120_000))
        file.mkdirs() // as if the disk was full
        assertEquals(SimSwitch.DENIED, sims.use(5, 120_000))
        file.delete()
        phone.data = -1
        assertEquals(SimSwitch.DENIED, sims.use(5, 120_000))
        phone.data = 2
        assertEquals(emptyList<Int>(), phone.chosen)
        assertRests(2)
    }

    @Test fun `a call comes first, and after it it goes back`() {
        sims.use(5, 120_000)
        phone.calls = true
        assertTrue(sims.end(keep = false))
        pass(600_000)
        assertUses(5)
        phone.calls = false
        pass(60_000)
        assertUses(2)
        assertRests(2)
    }

    @Test fun `but the end of this program does not wait for that`() {
        sims.leave() // there is nothing to do
        sims.use(5, 120_000)
        phone.calls = true
        sims.leave()
        assertUses(2)
        assertFalse(file.exists())
        assertEquals("one look is enough", listOf(5, 2), phone.chosen)
        phone.calls = false
        sims.use(5, 120_000)
        phone.settle()
        phone.away = true
        sims.leave()
        phone.away = false
        assertUses(5)
        sims = program() // perhaps there is another one some day
        sims.recover()
        assertRests(2)
    }

    @Test fun `and it does not believe Android too early`() {
        sims.use(5, 120_000) // Android has not begun with that, so the data of the other one still seems to be on
        sims.leave()
        assertFalse("else it could still do what it was told before", phone.isBusy)
        assertRests(2)
        sims.use(5, 120_000)
        sims.end(keep = false)
        sims.leave()
        assertFalse(phone.isBusy)
        assertRests(2)
    }

    @Test fun `if Android does not let it, everything is as before`() {
        phone.refusals = 1
        assertEquals(SimSwitch.DENIED, sims.use(5, 120_000))
        assertRests(2)
        phone.ignores = true
        assertEquals(SimSwitch.DENIED, sims.use(5, 120_000))
        assertRests(2)
    }

    @Test fun `Android is still busy with the way there when it goes back`() {
        phone.halves = 1
        assertEquals(SimSwitch.DENIED, sims.use(5, 120_000))
        phone.settle()
        phone.on -= 2 // that was still for the other one
        assertRests(2)
    }

    @Test fun `if it cannot go back at once it tries again, for as long as it takes`() {
        sims.use(5, 120_000)
        phone.refusals = 3
        sims.end(keep = false)
        assertUses(5)
        pass(15_000)
        assertUses(2)
        assertRests(2)

        sims.use(5, 120_000)
        phone.refusals = Int.MAX_VALUE
        sims.end(keep = false)
        pass(24 * 3_600_000)
        assertEquals("one thing after the other", 1, later.size)
        assertEquals("once each is enough", 2, "还换不回".toRegex().findAll(log.toString()).count())
        phone.refusals = 0
        pass(60_000)
        assertUses(2)
        assertRests(2)
    }

    @Test fun `half of it is not enough`() {
        sims.use(5, 120_000)
        assertUses(5)
        phone.halves = 1
        sims.end(keep = false)
        phone.settle()
        assertEquals("it is the one from before, but its data is off", 2 to emptySet<Int>(), phone.data to phone.on)
        pass(5_000)
        assertUses(2)
        assertRests(2)
    }

    @Test fun `the new SIM drops out, and Android takes another one without its data`() {
        for (next in listOf(2, -1)) {
            phone.inside = listOf(2, 5)
            sims.use(5, 120_000)
            phone.dropOut(5, next)
            sims.end(keep = false)
            phone.settle()
            assertEquals(2, phone.data)
            assertTrue("else nobody could reach the phone", 2 in phone.on)
            pass(5_000)
            assertFalse(file.exists())
        }
    }

    @Test fun `the one from before is not there for a while`() {
        sims.use(5, 120_000)
        phone.inside = listOf(5)
        sims.end(keep = false)
        pass(3_600_000)
        assertUses(5)
        phone.inside = listOf(2, 5)
        pass(60_000)
        assertUses(2)
        assertRests(2)
    }

    @Test fun `Android cannot say anything for a moment`() {
        sims.use(5, 120_000)
        phone.settle()
        phone.away = true
        sims.end(keep = false)
        pass(20_000)
        phone.away = false
        assertUses(5)
        pass(5_000)
        assertUses(2)
        assertRests(2)
    }

    @Test fun `the owner has been at the phone in the meantime`() {
        phone.inside = listOf(2, 5, 7)
        sims.use(5, 120_000)
        phone.choose(7)
        assertTrue(sims.end(keep = false))
        assertRests(7)
        assertEquals("that is not for this program to change", listOf(5), phone.chosen)
        phone.choose(2)
        sims.use(5, 120_000)
        phone.choose(2)
        sims.end(keep = false)
        assertRests(2)
    }

    @Test fun `after its own end it goes back too, however long that takes`() {
        sims.use(5, 120_000)
        pass(10_000)
        sims = program()
        assertTrue(file.exists())
        time += 7 * 24 * 3_600_000L
        sims.recover()
        assertUses(2)
        assertFalse("nothing can be kept any more", sims.end(keep = true))
        assertRests(2)

        sims.use(5, 120_000)
        sims = program()
        phone.calls = true
        sims.recover()
        assertUses(5)
        phone.calls = false
        assertRests(2)
    }

    @Test fun `but not if it has been settled`() {
        sims.recover() // there is no file
        sims.use(5, 120_000)
        sims.end(keep = true)
        sims = program()
        sims.recover()
        assertRests(5)
        for (wrong in listOf("", "2", "a b", "2 x")) {
            file.writeText(wrong)
            sims.recover()
            assertRests(5)
        }
    }
}
