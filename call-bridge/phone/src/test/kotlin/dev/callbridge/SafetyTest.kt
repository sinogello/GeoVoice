package dev.callbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

private val IDLE = PhoneState()
private fun ours(state: Int) = PhoneState(foreground = state)
private val both = PhoneState(PhoneState.ACTIVE, PhoneState.HOLDING)

class CallMachineTest {
    private val m = CallMachine()

    /** Reads [p] every half second from [from] up to and including [to]; true if the key was to be pressed at any time. */
    private fun read(p: PhoneState?, from: Long, to: Long = from) = (from..to step 500).map { m.read(p, it) }.any { it }

    @Test fun `follows a call to its end`() {
        m.dialed(Line(0))
        assertEquals(CallState.DIALING, m.visible(0))
        read(IDLE, 500)
        read(ours(PhoneState.DIALING), 1_000)
        assertEquals(CallState.DIALING, m.visible(1_000))
        read(ours(PhoneState.ALERTING), 1_500)
        assertEquals(CallState.RINGING, m.visible(1_500))
        read(ours(PhoneState.ACTIVE), 2_000)
        read(ours(PhoneState.HOLDING), 2_500)
        read(ours(PhoneState.ALERTING), 3_000)
        assertEquals("never goes back", CallState.ACTIVE, m.visible(3_000))
        read(IDLE, 3_500, 4_500)
        assertEquals("a short gap can be a handover", CallState.ACTIVE, m.visible(4_500))
        read(ours(PhoneState.ACTIVE), 5_000)
        assertFalse(read(IDLE, 5_500, 7_000))
        assertTrue(m.over)
        assertEquals("remote_hangup", m.reason)
        assertEquals(CallState.ENDED, m.visible(7_000))
    }

    @Test fun `reports an unanswered call`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ALERTING), 1_000)
        read(IDLE, 1_500, 3_000)
        assertEquals("no_answer", m.reason)
        val busy = CallMachine().apply { dialed(Line(0)) }
        for (t in 1_000L..3_000L step 500) busy.read(ours(PhoneState.DIALING), t)
        for (t in 3_500L..5_000L step 500) busy.read(IDLE, t)
        assertTrue(busy.over)
        assertEquals("it never rang", "not_connected", busy.reason)
    }

    @Test fun `presses the key again until the call is gone`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        m.end("local_hangup", 2_000)
        val pressed = (2_000L..6_000L step 250).filter { m.read(ours(PhoneState.ACTIVE), it) }
        assertEquals(listOf(2_000L, 3_500L, 5_000L), pressed)
        assertFalse("already hanging up", read(ours(PhoneState.DISCONNECTING), 7_000))
        assertEquals("not gone yet", CallState.ACTIVE, m.visible(7_000))
        assertFalse(m.read(IDLE, 7_250))
        assertFalse(m.over)
        m.read(IDLE, 7_650)
        assertTrue(m.over)
        assertEquals("local_hangup", m.reason)
    }

    @Test fun `does not hammer the key if it does not help`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        m.end("local_hangup", 2_000)
        val pressed = (2_000L..100_000L step 250).filter { m.read(ours(PhoneState.ACTIVE), it) }
        assertEquals(List(10) { 2_000 + it * 1_500L } + List(5) { 30_500 + it * 15_000L }, pressed)
    }

    @Test fun `waits for a call that was given up before it showed up`() {
        m.dialed(Line(0))
        m.end("local_hangup", 300)
        assertFalse(read(IDLE, 500, 6_000))
        assertEquals(CallState.DIALING, m.visible(6_000))
        assertEquals("the server waits 8 s", CallState.ENDED, m.visible(6_300))
        assertFalse(m.over)
        assertTrue("a late call is hung up all the same", read(ours(PhoneState.DIALING), 20_000))
        read(IDLE, 20_500, 21_000)
        assertTrue(m.over)
    }

    @Test fun `gives up on a call that never shows up`() {
        m.dialed(Line(0))
        read(IDLE, 500, 14_500)
        assertNull(m.reason)
        read(IDLE, 15_000)
        assertEquals("most likely it has no signal", "not_connected", m.reason)
        read(IDLE, 15_500, 29_500)
        assertFalse(m.over)
        read(IDLE, 30_000)
        assertTrue(m.over)
    }

    @Test fun `steps back when somebody at the phone takes another call`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        assertFalse(read(both, 2_000, 600_000))
        assertEquals("remote_hangup", m.reason)
        assertEquals(CallState.ENDED, m.visible(2_000))
        assertFalse("ours is still on hold", m.over)
        assertFalse(read(null, 600_500, 630_000))
        assertFalse(read(ours(PhoneState.ACTIVE), 630_500))
        assertTrue("the one that is left is not ours", m.over)
    }

    @Test fun `ends its call if it is left behind on hold`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        read(both, 2_000, 10_000)
        assertFalse(read(PhoneState(0, PhoneState.HOLDING), 10_500, 20_000))
        assertFalse(read(both, 20_500))
        assertFalse(read(PhoneState(PhoneState.DISCONNECTING), 20_750))
        assertFalse(read(PhoneState(0, PhoneState.HOLDING), 21_000, 49_000))
        assertTrue(read(PhoneState(0, PhoneState.HOLDING), 49_500))
        read(IDLE, 50_000, 50_500)
        assertTrue(m.over)
    }

    @Test fun `knows a call that somebody else has dialled`() {
        fun over(vararg looks: PhoneState): Boolean {
            val m = CallMachine().apply { dialed(Line(0)) }
            looks.forEachIndexed { i, p -> m.read(p, 1_000L + i * 250) }
            return m.over
        }
        val dialling = ours(PhoneState.DIALING)
        val ringing = ours(PhoneState.ALERTING)
        assertTrue(over(dialling, ringing, IDLE, dialling))
        assertTrue(over(dialling, ringing, ours(PhoneState.DISCONNECTING), dialling))
        assertTrue(over(dialling, ours(PhoneState.ACTIVE), dialling))
        assertFalse("tried again over the other network", over(dialling, IDLE, dialling))
        val m = CallMachine().apply { dialed(Line(0)); read(dialling, 1_000); end("local_hangup", 1_250) }
        assertTrue(m.read(dialling, 1_250))
        m.read(IDLE, 1_500)
        assertFalse("ours has been hung up", m.read(dialling, 5_000))
        assertTrue(m.over)
        assertFalse("a handover", over(dialling, ringing, IDLE, ringing))
    }

    @Test fun `does not reject a stranger while its own call is on hold`() {
        val held = PhoneState(0, PhoneState.HOLDING)
        val heldAndRinging = PhoneState(0, PhoneState.HOLDING, PhoneState.INCOMING)
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        m.end("local_hangup", 1_500)
        assertFalse(read(heldAndRinging, 1_500, 20_000))
        assertTrue(read(held, 20_500))
        val left = CallMachine(line = Line(0, seenAt = 0, taken = true)).apply { end("error", 0) }
        assertFalse((0L..60_000L step 500).any { left.read(heldAndRinging, it) })
        assertEquals("they may have been answered", 63_000L, (60_500L..70_000L step 500).first { left.read(held, it) })
    }

    @Test fun `presses the key blind only if nobody else was around`() {
        m.dialed(Line(0))
        read(PhoneState(PhoneState.ACTIVE, ringing = PhoneState.INCOMING), 1_000)
        m.end("local_hangup", 1_500)
        assertFalse("the stranger may have been answered", read(null, 1_500, 60_000))
        assertTrue(read(ours(PhoneState.ACTIVE), 60_500))
        assertFalse("it cannot see what the last press did", read(null, 61_000, 75_000))
        assertTrue(read(null, 75_500))
        assertFalse(read(ours(PhoneState.DISCONNECTING), 76_000))
        m.read(IDLE, 76_500)
        assertFalse("without a call the key switches the screen off", read(null, 76_750, 120_000))
        val left = CallMachine(line = Line(0, seenAt = 0)).apply { end("error", 0) }
        assertTrue(left.read(PhoneState(0, PhoneState.HOLDING), 500))
        left.missed()
        assertFalse("somebody may ring by now, and would be rejected", (750L..60_000L step 250).any { left.read(null, it) })
    }

    private fun ringing(state: Int) = PhoneState(state, ringing = PhoneState.INCOMING)

    /** After [before] one active call is left: is it still taken for ours? */
    private fun stillOurs(vararg before: PhoneState): Boolean {
        val m = CallMachine().apply { dialed(Line(0)) }
        before.forEachIndexed { i, p -> m.read(p, 1_000L + i * 250) }
        m.read(ours(PhoneState.ACTIVE), 1_000L + before.size * 250)
        return !m.ending
    }

    @Test fun `knows whose call is left`() {
        assertTrue("they gave up", stillOurs(ours(PhoneState.ACTIVE), ringing(PhoneState.ACTIVE)))
        assertTrue("they gave up", stillOurs(ringing(PhoneState.ALERTING), ours(PhoneState.ALERTING)))
        assertTrue("they gave up", stillOurs(ringing(PhoneState.ALERTING), ringing(PhoneState.ACTIVE)))
        assertTrue("they gave up", stillOurs(ringing(0), IDLE))
        assertTrue("a handover", stillOurs(ours(PhoneState.ACTIVE), IDLE))
        assertFalse("answering them ended ours", stillOurs(ringing(PhoneState.ALERTING)))
        assertFalse("ours was hung up", stillOurs(ringing(PhoneState.ACTIVE), ringing(PhoneState.DISCONNECTING)))
        assertFalse("ours was hung up", stillOurs(ringing(PhoneState.ACTIVE), ours(PhoneState.DISCONNECTING)))
        assertFalse("ours had gone", stillOurs(ringing(PhoneState.ACTIVE), ringing(0)))
        assertFalse("ours was never there", stillOurs(ringing(0)))
    }

    @Test fun `hands off after a key press if a stranger was ringing`() {
        for (gotThrough in listOf(true, false)) {
            val m = CallMachine().apply { dialed(Line(0)) }
            m.read(ringing(PhoneState.ACTIVE), 1_000)
            m.end("local_hangup", 1_250)
            assertTrue(m.read(ringing(PhoneState.ACTIVE), 1_250))
            if (!gotThrough) m.missed()
            assertEquals(!gotThrough, m.read(ours(PhoneState.ACTIVE), 1_500))
            assertEquals(gotThrough, m.over)
        }
    }

    @Test fun `does not mistake an incoming call for its own`() {
        m.dialed(Line(0))
        read(PhoneState(ringing = PhoneState.INCOMING), 500, 1_000)
        assertFalse(read(ours(PhoneState.ACTIVE), 1_500, 10_000))
        assertEquals("phone_busy", m.reason)
        assertEquals(CallState.ENDED, m.visible(1_500))
        assertFalse(read(PhoneState(PhoneState.ACTIVE, PhoneState.HOLDING), 10_500, 29_500))
        assertFalse(m.over)
        assertFalse(read(ours(PhoneState.ACTIVE), 30_000))
        assertTrue(m.over)
    }

    @Test fun `catches its own call after somebody else's`() {
        m.dialed(Line(0))
        read(PhoneState(ringing = PhoneState.INCOMING), 500, 1_000)
        read(ours(PhoneState.ACTIVE), 1_500, 10_000)
        assertFalse(read(IDLE, 10_500, 20_000))
        assertTrue(read(ours(PhoneState.DIALING), 20_500, 21_000))
        read(IDLE, 21_500, 22_000)
        assertTrue(m.over)
    }

    @Test fun `a waiting call does not count as ours`() {
        m.dialed(Line(0))
        read(PhoneState(PhoneState.ACTIVE, ringing = PhoneState.INCOMING), 1_000)
        m.end("local_hangup", 2_000)
        assertTrue(read(PhoneState(PhoneState.ACTIVE, ringing = PhoneState.INCOMING), 2_000))
        assertFalse("only the stranger is left", read(PhoneState(ringing = PhoneState.INCOMING), 2_500, 3_000))
        assertTrue(m.over)
    }

    @Test fun `ends a call it can no longer see`() {
        m.dialed(Line(0))
        read(ours(PhoneState.ACTIVE), 1_000)
        assertFalse(read(null, 1_500, 20_500))
        assertNull(m.reason)
        assertTrue(read(null, 21_000))
        assertEquals("error", m.reason)
        assertFalse(m.over)
    }

    @Test fun `nothing to hang up before dialling`() {
        m.end("rtc_failed", 15_000)
        assertTrue(m.over)
        assertFalse(m.watching)
        assertEquals(CallState.ENDED, m.visible(15_000))
    }

    @Test fun `a test gives way to a real call`() {
        val m = CallMachine(test = true)
        m.startTest()
        assertFalse(m.read(IDLE, 0))
        assertFalse(m.over)
        assertFalse(m.read(PhoneState(ringing = PhoneState.INCOMING), 1_000))
        assertTrue(m.over)
        assertEquals("phone_busy", m.reason)
    }
}

/** Ours is one that has come in, and Android has been asked to answer it. */
class AcceptedCallTest {
    private val ringing = PhoneState(ringing = PhoneState.INCOMING)
    private val mine = Line(1_000, slot = 0, incoming = true)
    private var ended: Boolean? = false
    private val asked = mutableListOf<Line>()
    private var m = CallMachine { asked += it; ended }.apply { accepted(mine, 2_000) }
    private var now = 2_000L

    /** One look every quarter of a second. The times when the end-call key was to be pressed. */
    private fun look(p: PhoneState?, ms: Long = 250) = (0 until ms step 250).mapNotNull {
        now += 250
        now.takeIf { _ -> m.watching && m.read(p, now) }
    }

    /** The guard, or the next daemon. All they know is the line. */
    private fun anew() { m = CallMachine(line = m.line) { asked += it; ended }.apply { end("error", now) } }

    @Test fun `is on as soon as it can be seen`() {
        assertEquals(emptyList<Long>(), look(ringing, 1_000))
        assertEquals(CallState.RINGING to true, m.state to m.urgent)
        look(ours(PhoneState.ACTIVE))
        assertEquals(CallState.ACTIVE to 3_250L, m.visible(now) to m.line!!.seenAt)
        assertFalse(m.urgent)
        look(IDLE, 1_750)
        assertEquals("remote_hangup" to true, m.reason to m.over)
        assertEquals(emptyList<Line>(), asked)
    }

    @Test fun `is over once nothing of it is left`() {
        look(IDLE, 1_500); look(ringing); look(IDLE, 1_500)
        assertFalse(m.over)
        look(IDLE)
        assertEquals("missed" to true, m.reason to m.over)
        m = CallMachine().apply { accepted(mine, now) }
        look(ringing.copy(ringing = PhoneState.DISCONNECTING), 5_000)
        assertFalse("on its way out", m.over)
        look(ours(PhoneState.DIALING))
        assertEquals("nobody can dial as long as it rings", "missed" to true, m.reason to m.over)
        m = CallMachine().apply { accepted(mine, now) }
        look(ours(PhoneState.DISCONNECTING)); look(IDLE, 1_750)
        assertEquals("it was on, although no look has shown that", "remote_hangup" to true, m.reason to m.over)
    }

    @Test fun `has ten seconds, and is ended after that`() {
        assertEquals(listOf(12_000L, 13_500L, 15_000L), look(ringing, 13_000))
        assertEquals("error", m.reason)
        assertEquals("the server does not wait longer", CallState.RINGING to CallState.ENDED, m.visible(17_999) to m.visible(18_000))
        assertEquals("on at last", listOf(16_500L), look(ours(PhoneState.ACTIVE), 1_500))
        look(IDLE, 750)
        assertTrue(m.over)
    }

    @Test fun `is hung up only if the key can hit nothing else`() {
        m.end("local_hangup", now)
        for (p in listOf(ringing.copy(other = PhoneState.INCOMING), ringing.copy(other = PhoneState.ACTIVE), ringing.copy(app = true), ringing.copy(ringing = PhoneState.DISCONNECTING), IDLE)) {
            assertEquals("$p", emptyList<Long>(), look(p, 1_000))
            assertEquals("$p, and now nobody can look", emptyList<Long>(), look(null))
        }
        assertEquals(1, look(ringing.copy(ringing = PhoneState.WAITING)).size)
        look(IDLE, 1_500)
        assertFalse("the key can have come too late, and it is just being answered", m.over)
        look(IDLE)
        assertEquals("local_hangup" to true, m.reason to m.over)
    }

    @Test fun `is hung up blind if it was alone at the last look`() {
        look(ringing)
        m.end("local_hangup", now)
        assertEquals(listOf(2_500L, 17_500L), look(null, 16_000))
    }

    @Test fun `asks for the call key after three seconds if nothing has happened`() {
        fun wants(p: PhoneState?, after: Long = 3_000) = CallMachine().apply { accepted(mine, 0); read(ringing, 250); read(p, after) }.wantsCallKey
        assertEquals(listOf(false, true), listOf(2_999L, 3_000L).map { wants(ringing, it) })
        for (p in listOf(null, IDLE, ours(PhoneState.ACTIVE), ringing.copy(other = PhoneState.INCOMING), ringing.copy(app = true), ringing.copy(ringing = PhoneState.DISCONNECTING)))
            assertFalse("$p", wants(p))
        look(ringing, 3_000)
        assertTrue(m.wantsCallKey)
        m.end("local_hangup", now)
        look(ringing)
        assertFalse(m.wantsCallKey)
        assertFalse("nobody has been asked", CallMachine().apply { dialed(Line(0)); read(ringing, 3_000) }.wantsCallKey)
    }

    @Test fun `gives way to a call that somebody at the phone has on the other SIM`() {
        look(ringing.copy(other = PhoneState.DIALING))
        assertEquals("phone_busy" to true, m.reason to m.handsOff)
        assertEquals(emptyList<Long>(), look(ringing.copy(other = PhoneState.ACTIVE), 5_000))
        assertEquals("answered all the same, and theirs waits", 1, look(PhoneState(PhoneState.ACTIVE, other = PhoneState.HOLDING), 1_000).size)
    }

    @Test fun `belongs to somebody at the phone who has another call and answers this one much later`() {
        for (theirs in listOf(ringing.copy(other = PhoneState.ACTIVE), ringing.copy(app = true), ringing.copy(other = PhoneState.INCOMING))) for (late in listOf(false, true)) {
            m = CallMachine().apply { accepted(mine, now) }
            look(theirs)
            m.end("local_hangup", now)
            look(theirs, if (late) 9_750 else 9_500)
            assertEquals("$theirs, late: $late", if (late) 0 else 1, look(PhoneState(PhoneState.ACTIVE), 1_000).size)
            assertEquals(late, m.over)
        }
        m = CallMachine().apply { accepted(mine, now); end("local_hangup", now) }
        look(null, 15_000)
        assertEquals("nobody has seen anybody else", 1, look(ours(PhoneState.ACTIVE), 1_000).size)
    }

    @Test fun `cannot be one that is being dialled, not even for a new process`() {
        look(ours(PhoneState.ACTIVE))
        val on = m.line
        for (line in listOf(on, on!!.copy(doubt = true))) for (theirs in listOf(PhoneState.DIALING, PhoneState.ALERTING)) {
            m = CallMachine(line = line)
            anew()
            assertEquals(emptyList<Long>(), look(ours(theirs), 5_000))
            assertTrue(m.over)
        }
    }

    @Test fun `a new process asks the call log before it touches anything`() {
        for (p in listOf(ringing, ours(PhoneState.ACTIVE))) {
            m = CallMachine(line = mine)
            anew()
            asked.clear()
            assertEquals("asking takes a second, so it looks again", listOf(now + 500), look(p, 1_000))
            assertEquals(listOf(mine), asked)
            m = CallMachine(line = mine)
            ended = true
            anew()
            assertEquals("ours has gone, and this is another one", emptyList<Long>() to true, look(p, 1_000) to m.over)
            ended = false
        }
        m = CallMachine(line = mine)
        anew()
        val since = now
        assertEquals("the last resort", listOf(since + 20_000), look(null, 30_000))
    }

    @Test fun `a new process knows that it was on before somebody at the phone had another one`() {
        look(ours(PhoneState.ACTIVE)); look(both)
        anew()
        look(PhoneState(PhoneState.DISCONNECTING, PhoneState.HOLDING))
        assertEquals("back by itself, while a third caller rings", listOf(now + 2_250), look(PhoneState(PhoneState.ACTIVE, ringing = PhoneState.WAITING), 2_250))
        m.missed()
        assertEquals("that one has given up, and has not been answered", 1, look(ours(PhoneState.ACTIVE)).size)
    }

    @Test fun `asks the call log if nobody could look for a while`() {
        look(null, 3_500); look(ringing)
        assertEquals("nothing can have happened", emptyList<Line>(), asked)
        look(null, 4_000); look(ringing)
        assertEquals("that look is a second old by now", 1 to false, asked.size to m.wantsCallKey)
        look(ringing)
        assertTrue(m.wantsCallKey)
        asked.clear()
        look(null, 4_000)
        ended = null
        look(ours(PhoneState.ACTIVE))
        assertEquals(1 to false, asked.size to m.line!!.seen)
        look(ours(PhoneState.ACTIVE))
        assertEquals("it does not answer, so what telephony shows has to do", 1 to true, asked.size to m.line!!.seen)
        m = CallMachine { true }.apply { accepted(mine, now) }
        look(null, 4_000); look(ringing)
        assertEquals("missed" to true, m.reason to m.over)
    }

    @Test fun `has its entry in the call log from the time when it began to ring`() {
        assertEquals(listOf(-4_000L, 3_000L), listOf(mine.madeFrom, mine.madeBy))
        assertEquals("not from when it was answered", 3_000L, mine.seen(60_000).madeBy)
        assertEquals("as before", listOf(-1_000L, 16_000L, 5_000L), Line(1_000).let { listOf(it.madeFrom, it.madeBy, it.seen(5_000).madeBy) })
    }
}

/** Somebody at the phone has a second call, so ours is on hold and they have the phone. */
class SecondCallTest {
    private val active = ours(PhoneState.ACTIVE)
    private val held = PhoneState(0, PhoneState.HOLDING)
    private val coming = ours(PhoneState.HOLDING)       // on hold as well, but about to be active
    private val going = PhoneState(PhoneState.DISCONNECTING, PhoneState.HOLDING)
    private val changing = PhoneState(PhoneState.HOLDING, PhoneState.HOLDING)
    private var ended: Boolean? = false
    private val asked = mutableListOf<Line>()
    private val m = CallMachine { asked += it; ended }
    private var now = 60_000L

    init { m.dialed(Line(500)); m.read(active, 1_000); m.read(both, now) }

    /** One look every quarter of a second. The times when the key was to be pressed, counted from the last look at two calls. */
    private var bothAt = now
    private fun look(p: PhoneState, ms: Long = 250): List<Long> = (0 until ms step 250).mapNotNull {
        now += 250
        if (p.foreground != 0 && p.background != 0) bothAt = now
        (now - bothAt).takeIf { _ -> m.watching && m.read(p, now) }
    }

    @Test fun `ends its call when theirs has gone, and the call log has had its time`() {
        look(going, 500); look(held, 500)
        assertEquals("on hold, about to come back", emptyList<Long>(), look(held, 250))
        assertEquals(listOf(2_250L, 3_750L, 5_250L), look(active, 4_500))
        look(IDLE, 750)
        assertTrue(m.over)
        assertEquals("a call that was made later is not ours", listOf(500L to 1_000L), asked.map { it.dialedAt to it.madeBy })
    }

    @Test fun `ends its call if that shows in front, still on hold`() {
        assertEquals(listOf(2_250L), look(coming, 2_250))
    }

    @Test fun `takes the active one for theirs if theirs was not seen to go`() {
        assertEquals(emptyList<Long>(), look(active))
        assertTrue(m.over)
    }

    @Test fun `does not even ask the call log if ours was seen to go`() {
        look(PhoneState(PhoneState.ACTIVE, PhoneState.DISCONNECTING))
        assertEquals(emptyList<Long>(), look(active))
        assertEquals(true to emptyList<Line>(), m.over to asked)
    }

    @Test fun `leaves a call to somebody who has taken it back`() {
        assertEquals(emptyList<Long>(), look(held, 3_500) + look(active))
        assertTrue(m.over)
    }

    @Test fun `waits longer for its call to come back if they have pressed the red button`() {
        look(going)
        assertEquals(emptyList<Long>(), look(held, 10_000))
        assertEquals(listOf(10_500L), look(active, 500))
    }

    @Test fun `but not for ever`() {
        look(going)
        assertEquals("somebody has taken it back", emptyList<Long>(), look(held, 10_250) + look(active))
        assertTrue(m.over)
    }

    @Test fun `does not reject a third caller while its call comes back from hold`() {
        look(going)
        assertEquals(emptyList<Long>(), look(PhoneState(PhoneState.HOLDING, ringing = PhoneState.INCOMING), 3_000))
        assertEquals("they may have been answered", listOf(5_500L), look(coming, 2_500))
    }

    @Test fun `looks once more before it presses the key`() {
        look(held, 28_250)
        assertEquals(1, asked.size)
        assertEquals("somebody has just taken it back", emptyList<Long>(), look(active, 5_000))
        assertTrue(m.over)
    }

    @Test fun `asks again if somebody else may have been answered since`() {
        look(going); look(active, 2_000)
        assertEquals(1, asked.size)
        ended = true                // ours had to go for them
        look(PhoneState(PhoneState.DISCONNECTING, ringing = PhoneState.INCOMING))
        assertEquals(emptyList<Long>(), look(active, 10_000))
        assertTrue(m.over)
    }

    @Test fun `leaves its call to somebody who changes over to it`() {
        look(changing)
        assertTrue(m.over)
        assertEquals(CallState.ENDED to "remote_hangup", m.visible(now) to m.reason)
    }

    @Test fun `hangs up nobody after a change that did not show`() {
        ended = true                // theirs and ours have changed places, and ours is hung up
        look(going); look(held, 500)
        assertEquals(emptyList<Long>(), look(active, 10_000))
        assertTrue(m.over)
    }

    @Test fun `hangs up nobody after a third caller`() {
        look(PhoneState(PhoneState.ACTIVE, PhoneState.DISCONNECTING, PhoneState.INCOMING), 500)        // ours has to go for them
        ended = true
        look(PhoneState(0, PhoneState.ACTIVE, PhoneState.INCOMING)); look(PhoneState(0, PhoneState.HOLDING, PhoneState.INCOMING), 500)
        look(both, 5_000); look(going, 500)
        assertEquals(emptyList<Long>(), look(held, 500) + look(active, 10_000))
        assertTrue(m.over)
    }

    @Test fun `asks the call log again if that does not answer, but not for ever`() {
        ended = null
        look(going); look(active, 2_500)
        ended = true
        assertEquals(emptyList<Long>(), look(active))
        assertTrue(m.over)
        val m = CallMachine { null }.apply { dialed(Line(0)); read(active, 1_000); read(going, 2_000) }
        assertEquals(6_500L, (2_250L..20_000L step 250).first { m.read(active, it) })
    }

    @Test fun `ends its call if that comes back before theirs has quite gone`() {
        look(PhoneState(PhoneState.HOLDING, PhoneState.DISCONNECTING))
        assertEquals(listOf(2_250L), look(active, 2_250))
    }

    private val dialling = PhoneState(PhoneState.DIALING, PhoneState.ACTIVE)     // theirs, and ours is not on hold yet

    @Test fun `ends its call if the network refuses to put it on hold`() {
        val m = CallMachine().apply { dialed(Line(0)); read(active, 1_000) }
        assertFalse(m.read(dialling, 2_000) || m.read(dialling, 2_250))
        assertEquals(listOf(4_500L, 6_000L), (2_500L..6_000L step 250).filter { m.read(active, it) })
    }

    @Test fun `ends its call if that goes on hold for a call that they have thought better of`() {
        look(dialling)
        assertEquals("they may want it back", emptyList<Long>(), look(PhoneState(0, PhoneState.ACTIVE)) + look(held, 34_500))
        assertEquals(listOf(35_250L), look(held, 1_000))
    }

    /** The same over 2G or 3G: ours is shown on hold before the network has agreed to that. */
    private val heldAtOnce = PhoneState(PhoneState.DIALING, PhoneState.HOLDING)

    @Test fun `ends its call if theirs was not put through, although ours was shown on hold`() {
        look(heldAtOnce, 750)
        assertEquals(listOf(2_250L), look(active, 2_250))
    }

    @Test fun `leaves theirs alone if that is answered just as ours goes`() {
        ended = true
        look(heldAtOnce, 750)
        assertEquals(emptyList<Long>(), look(active, 10_000))
        assertTrue(m.over)
    }

    @Test fun `needs no call log if theirs still rings and ours has gone`() {
        look(heldAtOnce, 750); look(ours(PhoneState.ALERTING))
        assertEquals(true to emptyList<Line>(), m.over to asked)
    }

    @Test fun `needs no call log once theirs has been put through`() {
        look(heldAtOnce, 750); look(both); look(active)
        assertEquals("they may have made a conference of the two", true to emptyList<Line>(), m.over to asked)
    }
}

class JournalTest {
    @get:Rule val folder = TemporaryFolder()
    private val file by lazy { folder.root.resolve("current-call") }
    private val journal by lazy { Journal(file, "boot-1") }

    private fun noted(vararg notes: String) = journal.apply { begin("c1"); notes.forEach(::add) }.unfinished(10_000)!!

    @Test fun `knows what a call has left behind`() {
        val (id, left) = noted("silenced", "mic false", "dial 4000", "line seen 5000", "line seen 5000 doubt")
        assertEquals("c1", id)
        assertEquals(Line(4_000, seenAt = 5_000, doubt = true), left!!.line)
        assertEquals(listOf(false, true), listOf(left.micMuted, left.silenced))
        assertEquals("nothing touched yet", listOf(null, false), noted("dial 4000").second!!.let { listOf(it.micMuted, it.silenced) })
    }

    @Test fun `knows what has been put right`() {
        noted("silenced", "mic false", "dial 4000", "line seen 5000", "over").second!!.let {
            assertNull(it.line)
            assertEquals(listOf(false, true), listOf(it.micMuted, it.silenced))
        }
        assertEquals(listOf(null, false), noted("silenced", "mic true", "restored").second!!.let { listOf(it.micMuted, it.silenced) })
        assertEquals("c1" to null, noted("dial 4000", "line seen 5000", "done"))
        journal.end()
        assertNull(journal.unfinished(10_000))
    }

    @Test fun `a call does not outlive the phone's restart or its own limit, but the silence may`() {
        noted("silenced", "dial 4000", "line seen 5000")
        fun left(journal: Journal, now: Long) = journal.unfinished(now)!!.second!!.let { it.line to it.silenced }
        assertEquals(null to true, left(Journal(file, "boot-2"), 10_000))
        assertEquals(null to true, left(journal, 4_000 + Limits.CALL_MS))
        assertEquals("the clock has started again", null to true, left(journal, 3_999))
    }

    @Test fun `does not stumble over anything else`() {
        for (text in listOf("", "\n", "just-an-id", "call c1", "a b c")) {
            file.writeText(text)
            assertNull(text, journal.unfinished(10_000))
        }
        file.writeText("call c1 boot-1\ndial\nline seen\nvolume 8\nmic\nnonsense\n")
        assertEquals("c1", journal.unfinished(10_000)!!.first)
    }

    @Test fun `every state of the line survives`() {
        for (i in 0..511) {
            val stale = mapOf(0 to Slot(PhoneState.ACTIVE, PhoneState.HOLDING), 1 to Slot(0, PhoneState.HOLDING))
            val dialled = Line(4_000, slot = i shr 5 and 1, stale = if (i and 64 != 0) stale else emptyMap(), incoming = i and 256 != 0)
            val begin = if (dialled.incoming) Leftover.answer(dialled) else Leftover.dial(dialled)
            val line = dialled.copy(
                seenAt = if (i and 1 != 0) 5_000 else null, taken = i and 2 != 0, doubt = i and 4 != 0, stuck = i and 8 != 0,
                backBy = if (i and 16 != 0) 9_000 else null, beside = i and 128 != 0,
            )
            assertEquals(dialled, noted(begin).second!!.line)
            assertEquals(line, noted(begin, Leftover.note(line)).second!!.line)
            assertEquals("something has happened there", line.copy(stale = stale - 0), noted(begin, Leftover.note(line.copy(stale = stale - 0))).second!!.line)
        }
        assertEquals("nobody knows the SIM", Line(4_000), noted(Leftover.dial(Line(4_000))).second!!.line)
        assertEquals("an older daemon", Line(4_000, seenAt = 5_000), noted("dial 4000", "line seen 5000").second!!.line)
    }

    private val events = mutableListOf<String>()
    private var time = 600_000L
    private val phone = FakePhone(events) { time }

    /** What the next daemon does about a call that was dialled 100 s ago, with everything still to be put right. */
    private fun settle(line: String = "line seen 501000", begin: String = "dial 500000"): Boolean {
        val left = journal.apply { begin("c1"); listOf("silenced", "mic false", begin, line).forEach(::add) }.unfinished(time)!!.second!!
        return journal.settle(left.recheck(phone), phone, 60_000, { time }, { time += it }) { mic, silenced -> events += "restore $mic $silenced" }
    }

    @Test fun `ends the call that is left and then puts the sound back`() {
        phone.now = ours(PhoneState.ACTIVE)
        assertTrue(settle())
        assertEquals(listOf("press", "restore false true"), events)
        assertEquals("c1" to null, journal.unfinished(time))
    }

    @Test fun `ends a call that was being answered, whether it still rings or not`() {
        for (p in listOf(PhoneState(ringing = PhoneState.INCOMING), ours(PhoneState.ACTIVE))) for (line in listOf("line", "line seen 501000")) {
            if (p.rings && "seen" in line) continue
            events.clear()
            phone.now = p
            assertTrue(settle(line, begin = "answer 500000 0"))
            assertEquals("$p, $line", listOf("press", "restore false true"), events)
            events.clear()
            phone.now = p
            phone.ended = true
            assertTrue(settle(line, begin = "answer 500000 0"))
            assertEquals("ours is over, and somebody else calls", listOf("restore false true"), events)
            phone.ended = false
        }
    }

    @Test fun `leaves alone what has come after its call`() {
        phone.now = ours(PhoneState.ACTIVE)
        phone.ended = true
        assertTrue(settle())
        assertEquals(listOf("restore false true"), events)
    }

    @Test fun `knows whose call is left when somebody at the phone had two`() {
        for ((line, whose) in listOf(
            "line seen 501000 taken" to "theirs", "line seen 501000 taken back 600000" to "ours",
            "line seen 501000 taken back 599999" to "taken back by hand", "line seen 501000 taken back 0" to "ours",
        )) {
            events.clear()
            phone.now = ours(PhoneState.ACTIVE)
            assertTrue(settle(line))
            assertEquals(line, listOf("restore false true") + if (whose == "ours") listOf("press") else emptyList(), events)
            time = 600_000
        }
    }

    @Test fun `does not forget a call that is still on`() {
        phone.now = ours(PhoneState.ACTIVE)
        phone.ended = false
        phone.keyWorks = false
        assertFalse(settle())
        assertEquals("not while ours is on", setOf("press"), events.toSet())
        journal.unfinished(time)!!.second!!.let { assertEquals(listOf(500_000L, true), listOf(it.line?.dialedAt, it.silenced)) }

        events.clear()
        phone.now = both
        assertFalse(settle())
        assertEquals("somebody needs the sound", listOf("restore false true"), events)
        journal.unfinished(time)!!.second!!.let { assertEquals(listOf(500_000L, false), listOf(it.line?.dialedAt, it.silenced)) }
    }

    @Test fun `goes on hanging up even if the sound cannot be put back`() {
        phone.now = both
        val over = journal.settle(Leftover(Line(0, seenAt = 0), false, true), phone, 60_000, { time }, {
            time += it
            if (time > 610_000 && events.isEmpty()) phone.now = PhoneState(0, PhoneState.HOLDING)
        }) { _, _ -> error("dead") }
        assertTrue(over)
        assertEquals(listOf("press"), events)
    }
}

class LimitsTest {
    private var now = 1_000L
    private val limits = Limits { now }.apply { socketUp() }

    @Test fun `WebRTC gets 15 s to connect and 12 s to recover`() {
        assertNull(limits.breach())
        limits.begin()
        now += 14_999
        limits.rtcDown()        // "connecting" is no fresh start
        assertNull(limits.breach())
        now += 1
        assertEquals("rtc_failed", limits.breach())
        limits.rtcUp()
        now += 600_000
        assertNull(limits.breach())
        limits.rtcDown()
        now += 11_999
        limits.rtcDown()
        assertNull(limits.breach())
        now += 1
        assertEquals("rtc_failed", limits.breach())
        limits.rtcUp()
        assertNull(limits.breach())
        limits.rtcFailed()
        assertEquals("rtc_failed", limits.breach())
    }

    @Test fun `the socket may be gone for 30 s and a call may last 2 h`() {
        limits.begin()
        limits.rtcUp()
        limits.socketDown()
        now += 29_999
        limits.socketDown()
        assertNull(limits.breach())
        now += 1
        assertEquals("phone_lost", limits.breach())
        limits.socketUp()
        assertNull(limits.breach())
        now += 2 * 3600_000L - 30_001
        assertNull(limits.breach())
        now += 1
        assertEquals("time_limit", limits.breach())
        limits.finish()
        assertNull(limits.breach())
    }
}

class WatchdogTest {
    private var now = 0L
    private val limits = Limits { now }.apply { socketUp() }
    private val deaths = mutableListOf<String>()
    private val dog = Watchdog(limits) { deaths += it }

    private fun seconds(n: Int, beating: Boolean) = repeat(n) {
        now += 1_000
        if (beating) limits.beats += 4
        dog.check()
    }

    @Test fun `is quiet while all is well`() {
        seconds(100, beating = false)
        limits.begin()
        limits.rtcUp()
        seconds(3_000, beating = true)
        assertEquals(emptyList<String>(), deaths)
    }

    @Test fun `acts when the executor hangs`() {
        limits.begin()
        limits.rtcUp()
        seconds(5, beating = true)
        seconds(19, beating = false)
        assertEquals(0, deaths.size)
        seconds(1, beating = false)
        assertEquals(1, deaths.size)
    }

    @Test fun `acts when a limit is not enforced`() {
        limits.begin()
        limits.rtcUp()
        limits.rtcFailed()
        seconds(4, beating = true)
        assertEquals(0, deaths.size)
        seconds(1, beating = true)
        assertEquals(1, deaths.size)
    }

    @Test fun `gives the executor time once it has started to hang up`() {
        limits.begin()
        limits.rtcFailed()
        seconds(3, beating = true)
        limits.ending = true
        seconds(60, beating = true)
        assertEquals(0, deaths.size)
    }
}
