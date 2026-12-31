package dev.callbridge

import dev.callbridge.PhoneState.Companion.ACTIVE
import dev.callbridge.PhoneState.Companion.ALERTING
import dev.callbridge.PhoneState.Companion.DIALING
import dev.callbridge.PhoneState.Companion.DISCONNECTING
import dev.callbridge.PhoneState.Companion.HOLDING
import dev.callbridge.PhoneState.Companion.INCOMING
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ours is on slot 1 here, and somebody at the phone uses slot 0. */
class TwoSimsTest {
    private val line = Line(0, slot = 1)
    private fun seen(theirs: Slot, ours: Slot, line: Line? = this.line) = PhoneState.of(mapOf(0 to theirs, 1 to ours), line)

    @Test fun `with one SIM nothing changes`() {
        for (f in 0..8) for (b in 0..8) for (r in 0..8) for (slot in listOf(0, 1)) {
            val slots = mapOf(slot to Slot(f, b, r), 1 - slot to Slot())
            assertEquals(PhoneState(f, b, r), PhoneState.of(slots, Line(0, slot = slot)))
            assertEquals("before the call", PhoneState(f, b, r), PhoneState.of(slots))
            assertEquals("nobody knows its slot", PhoneState(f, b, r), PhoneState.of(slots, Line(0)))
        }
    }

    @Test fun `shows theirs in front of ours, as on one SIM`() {
        assertEquals(PhoneState(ACTIVE, HOLDING, other = ACTIVE), seen(Slot(ACTIVE), Slot(0, HOLDING)))
        assertEquals("about to be active", PhoneState(ACTIVE, HOLDING, other = ACTIVE), seen(Slot(0, ACTIVE), Slot(0, HOLDING)))
        assertEquals(PhoneState(DIALING, HOLDING, other = DIALING), seen(Slot(DIALING), Slot(0, HOLDING)))
        assertEquals("the red button", PhoneState(DISCONNECTING, HOLDING, other = DISCONNECTING), seen(Slot(DISCONNECTING), Slot(0, HOLDING)))
        assertEquals("changing over", PhoneState(ACTIVE, HOLDING, other = HOLDING), seen(Slot(0, HOLDING), Slot(0, HOLDING)))
        assertEquals("and ours comes back", PhoneState(ACTIVE, HOLDING, other = HOLDING), seen(Slot(0, HOLDING), Slot(HOLDING)))
    }

    @Test fun `says what a pair cannot say`() {
        assertEquals("a call of theirs alone is not ours", PhoneState(other = ACTIVE), seen(Slot(ACTIVE), Slot()))
        assertEquals("it only rings", PhoneState(ACTIVE, other = INCOMING), seen(Slot(ringing = INCOMING), Slot(ACTIVE)))
        assertEquals("ours goes on hold for it", PhoneState(0, ACTIVE, other = INCOMING), seen(Slot(ringing = INCOMING), Slot(0, ACTIVE)))
        assertEquals("ours has the line", PhoneState(ACTIVE, other = HOLDING), seen(Slot(0, HOLDING), Slot(ACTIVE)))
        assertEquals("ours has the line", PhoneState(ALERTING, other = HOLDING), seen(Slot(0, HOLDING), Slot(ALERTING)))
        assertEquals("two on our SIM", PhoneState(ACTIVE, HOLDING, INCOMING), seen(Slot(), Slot(ACTIVE, HOLDING, INCOMING)))
        for (theirs in listOf(Slot(ACTIVE), Slot(0, HOLDING), Slot(ringing = INCOMING)))
            assertFalse("the phone is in use", seen(theirs, Slot(), line = null)!!.idle || seen(theirs, Slot())!!.idle)
        assertNull("a dump without our slot", PhoneState.of(mapOf(0 to Slot()), line))
    }

    @Test fun `does not believe in what the other SIM showed before, until that changes`() {
        val line = line.copy(stale = mapOf(0 to Slot(ACTIVE)))
        assertEquals(PhoneState(ALERTING, stale = line.stale), seen(Slot(ACTIVE), Slot(ALERTING), line))
        assertEquals(PhoneState(DIALING, HOLDING, other = DIALING), seen(Slot(DIALING), Slot(0, HOLDING), line))
        val m = CallMachine().also { it.dialed(line) }
        m.read(seen(Slot(ACTIVE), Slot(ACTIVE), m.line), 1_000)
        m.read(seen(Slot(ringing = INCOMING), Slot(ACTIVE), m.line), 2_000)
        assertFalse(m.handsOff)
        m.read(seen(Slot(ACTIVE), Slot(0, HOLDING), m.line), 3_000)
        assertTrue("this one is real", m.handsOff)
    }

    @Test fun `and what its own SIM showed`() {
        val m = CallMachine().also { it.dialed(line.copy(stale = mapOf(1 to Slot(ACTIVE)))) }
        m.read(seen(Slot(), Slot(ACTIVE), m.line), 250)
        assertEquals("the audio is in call mode already, but ours is only about to be dialled", CallState.DIALING, m.state)
        m.read(seen(Slot(), Slot(DIALING), m.line), 750)
        assertFalse(m.over)
        m.read(seen(Slot(), Slot(ACTIVE), m.line), 5_000)
        assertEquals("this is ours", CallState.ACTIVE, m.state)
        m.end("local_hangup", 6_000)
        assertTrue(m.read(seen(Slot(), Slot(ACTIVE), m.line), 6_000))
    }

    @Test fun `ends ours even if nobody has seen it go out and it looks like the old one`() {
        val m = CallMachine().also { it.dialed(line.copy(stale = mapOf(1 to Slot(ACTIVE)))) }
        fun look(now: Long, late: Boolean) = m.read(PhoneState.of(mapOf(0 to Slot(), 1 to Slot(ACTIVE)), m.line, late), now)
        for (now in listOf(15_000L, 17_000L)) assertFalse(look(now, late = false))
        assertEquals("not_connected", m.reason)
        assertTrue("a call in Telecom must be ours by now", look(Line.LATE_MS, late = true))
        assertFalse(m.over)
        look(Line.LATE_MS + 1_000, late = false)
        look(Line.LATE_MS + 2_000, late = false)
        assertTrue("and now there is none", m.over)
    }

    @Test fun `does not take the old one for ours because somebody talks on the other SIM`() {
        val line = line.copy(stale = mapOf(1 to Slot(ACTIVE)))
        for (theirs in listOf(Slot(ACTIVE), Slot(0, HOLDING), Slot(DISCONNECTING)))
            assertFalse("the key would hit theirs", PhoneState.of(mapOf(0 to theirs, 1 to Slot(ACTIVE)), line, late = true)!!.hasCall)
    }

    private val m = CallMachine().also { it.dialed(line) }
    private var now = 0L
    /** One look every quarter of a second. How often was the key to be pressed? */
    private fun look(theirs: Slot, ours: Slot, ms: Long = 250) = (0 until ms step 250).count {
        now += 250
        m.watching && m.read(seen(theirs, ours, m.line), now)
    }

    @Test fun `never takes a call on the other SIM for its own`() {
        assertEquals(0, look(Slot(), Slot(), 500) + look(Slot(ACTIVE), Slot(), 20_000))
        assertEquals("phone_busy" to true, m.reason to m.handsOff)
        assertFalse("ours can still come", m.over)
        assertEquals("their call is on hold for it", 1, look(Slot(0, HOLDING), Slot(DIALING), 1_000))
        assertEquals(0, look(Slot(0, HOLDING), Slot(DISCONNECTING)) + look(Slot(ACTIVE), Slot(), 1_750))
        assertTrue(m.over)
    }

    @Test fun `lets the other SIM ring, and gives way when it is answered`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ringing = INCOMING), Slot(ACTIVE))
        assertEquals("looks more often now", false to true, m.ending to m.urgent)
        look(Slot(ringing = INCOMING), Slot(0, ACTIVE)); look(Slot(ringing = INCOMING), Slot(0, HOLDING))
        assertFalse(m.ending || m.handsOff)
        assertEquals(0, look(Slot(ACTIVE), Slot(0, HOLDING), 60_000))
        assertEquals("remote_hangup" to true, m.reason to m.handsOff)
        assertEquals("ours comes back when they press the red button", 1,
            look(Slot(DISCONNECTING), Slot(0, HOLDING)) + look(Slot(), Slot(HOLDING), 500) + look(Slot(), Slot(ACTIVE), 3_000))
    }

    @Test fun `hangs up its own call while the other SIM rings, but not from hold`() {
        look(Slot(), Slot(ACTIVE))
        m.end("local_hangup", now)
        assertEquals("the key would reject them", 0, look(Slot(ringing = INCOMING), Slot(0, HOLDING), 5_000))
        assertEquals(1, look(Slot(ringing = INCOMING), Slot(ACTIVE), 1_000))
        assertFalse("whoever rings may have been answered since", (0L..60_000 step 250).any { m.read(null, now + it) })
    }

    @Test fun `knows its call by the slot, even if the first look shows it behind theirs`() {
        for (i in 1..20) { now += 250; m.read(null, now) }
        assertEquals(0, look(Slot(ACTIVE), Slot(0, HOLDING), 40_000))
        assertEquals("theirs has gone, and Telecom has taken ours off hold", 1,
            look(Slot(DISCONNECTING), Slot(0, HOLDING)) + look(Slot(), Slot(ACTIVE), 3_000))
        assertFalse(m.over)
    }

    @Test fun `is over when only their call is left`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ACTIVE), Slot(0, HOLDING), 5_000)
        look(Slot(ACTIVE), Slot(), 1_250)
        assertFalse("a handover can hide ours for a moment", m.over)
        look(Slot(ACTIVE), Slot(), 500)
        assertTrue(m.over)
    }

    @Test fun `leaves its call to somebody who changes over to it`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ACTIVE), Slot(0, HOLDING), 5_000)
        look(Slot(0, ACTIVE), Slot(0, HOLDING)); look(Slot(0, HOLDING), Slot(0, HOLDING), 500)
        assertFalse("nobody knows yet whether that works", m.over)
        assertEquals(0, look(Slot(0, HOLDING), Slot(ACTIVE)))
        assertTrue(m.over)
    }

    @Test fun `and also if theirs ends just then`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ACTIVE), Slot(0, HOLDING), 5_000)
        look(Slot(0, HOLDING), Slot(0, HOLDING)); look(Slot(), Slot(0, HOLDING), 500)
        assertEquals(0, look(Slot(), Slot(ACTIVE)))
        assertTrue(m.over)
    }

    @Test fun `but ends it if it stays on hold after that`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ACTIVE), Slot(0, HOLDING), 5_000)
        look(Slot(0, HOLDING), Slot(0, HOLDING))
        assertEquals(0, look(Slot(), Slot(0, HOLDING), 24_500))
        assertEquals(1, look(Slot(), Slot(0, HOLDING), 1_500))
    }

    @Test fun `knows its call by the slot, also in the next process`() {
        look(Slot(), Slot(ACTIVE)); look(Slot(ACTIVE), Slot(0, HOLDING), 5_000)
        val left = Leftover.read("${Leftover.dial(line)}\n${Leftover.note(m.line!!)}\n".reader().buffered())!!.line!!
        assertEquals(m.line, left)
        val next = CallMachine(line = left).apply { end("error", now) }
        assertEquals("theirs has gone in between, and Telecom has taken ours off hold", 1,
            (250L..3_000 step 250).count { next.read(seen(Slot(), Slot(ACTIVE), next.line), now + it) })
        val sameSim = CallMachine(line = left.copy(beside = false)).apply { end("error", now) }
        assertFalse(sameSim.read(seen(Slot(), Slot(ACTIVE), left), now + 250))
        assertTrue("on one SIM that is theirs", sameSim.over)
    }
}
