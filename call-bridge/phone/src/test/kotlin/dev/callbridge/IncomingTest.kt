package dev.callbridge

import dev.callbridge.PhoneState.Companion.ACTIVE
import dev.callbridge.PhoneState.Companion.DIALING
import dev.callbridge.PhoneState.Companion.DISCONNECTING
import dev.callbridge.PhoneState.Companion.HOLDING
import dev.callbridge.PhoneState.Companion.INCOMING
import dev.callbridge.PhoneState.Companion.WAITING
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import kotlin.math.abs

/** Somebody calls: what the bridge tells the server, and what it does to the phone. */
class IncomingTest {
    private var w = World()
    private val log = ByteArrayOutputStream()

    @Before fun catchLog() { Log.out = PrintStream(log, true) }
    @After fun releaseLog() { Log.out = System.out }

    private fun state(foreground: Int = 0, background: Int = 0, ringing: Int = 0, app: Boolean = false, other: Int = 0) {
        w.fake.now = PhoneState(foreground, background, ringing, app, other)
    }
    private fun happened(what: String) = w.events.count { it == what }
    private val touched get() = w.events.filter { it in setOf("press", "answer", "call key", "silence") }
    private val offers get() = w.sentOf("call.incoming")
    private val id get() = offers.last().getString("callId")
    private val busy get() = w.sentOf("phone.hello").lastOrNull()?.getBoolean("busy")
    private val missed get() = w.sentOf("call.missed").map { it.getString("callId") }
    private val types get() = w.sent.map { it.getString("type") }
    private fun back() { w.sent.clear(); w.online = true; w.bridge.connected() }

    private fun ring() { state(ringing = INCOMING); w.run(500) }
    private fun answer() = w.receive("call.answer", "callId" to id, "iceServers" to JSONArray("""[{"urls":"stun:h"}]"""))
    private fun offer(sdp: String) = w.receive("rtc.offer", "callId" to id, "sdp" to sdp)
    private fun candidate(name: String) = w.receive("rtc.ice", "callId" to id, "candidate" to JSONObject().put("candidate", name))

    /** How far answering has got: offered, WebRTC is on its way, WebRTC is there but not the guard, Android has been asked to answer, on. */
    private enum class Step { OFFERED, CONNECTING, CONNECTED, ASKED, ON }
    private val untouched = listOf(Step.OFFERED, Step.CONNECTING, Step.CONNECTED)

    private fun at(step: Step): String {
        w = World()
        ring()
        if (step == Step.OFFERED) return id
        if (step == Step.CONNECTED) w.guard.ready = false
        answer()
        w.run(500)
        if (step == Step.CONNECTING) return id
        w.limits.rtcUp()
        if (step == Step.ASKED) w.fake.onAnswer = {}
        w.run(500)
        return id
    }

    /** Nothing is left of the last call, and the next one can come. */
    private fun assertFree(why: Any? = null) {
        assertFalse("$why", w.limits.running || w.ticking || !w.media.closed || w.media.silent)
        assertNull("$why", w.limits.line)
        assertNull("$why", w.remembered)
    }

    // ---- noticing

    @Test fun `tells the owner who calls`() {
        w.fake.number = "138 0013 8000"
        ring()
        val m = offers.single()
        assertTrue(id, Regex("[0-9a-f]{32}").matches(id))
        assertEquals("13800138000" to 2, m.getString("number") to m.getInt("sim"))
        assertTrue(abs(System.currentTimeMillis() - m.getLong("at")) < 5_000)
        w.run(20_000)
        assertEquals("once", 1, offers.size)
        assertEquals("the phone rings all by itself", emptyList<String>(), w.events)
        assertTrue(log.toString(), "*********00" in log.toString())
        assertFalse(log.toString(), "1380013" in log.toString())
    }

    @Test fun `reads telephony only if there is a call`() {
        w.inCall = { false }
        state(ringing = INCOMING)
        val looks = w.fake.looks.size
        w.run(5_000)
        assertEquals(looks, w.fake.looks.size)
        w.inCall = { true }
        w.run(500)
        assertEquals(1, offers.size)
    }

    @Test fun `does not believe in a call that telephony has lost on the other SIM, until that changes`() {
        val lost = mapOf(1 to Slot(0, HOLDING))
        fun offered() {
            w = World()
            w.fake.stale = lost + (0 to Slot(ACTIVE))
            w.fake.now = PhoneState(ringing = INCOMING, stale = lost)
            w.run(500)
        }
        offered()
        assertEquals("on this SIM ours will look just like that", lost, w.fake.looks.last()!!.stale)
        ring(); w.run(500)
        assertEquals("a real one can look like that too", emptyMap<Int, Slot>(), w.fake.looks.last()!!.stale)
        offered()
        answer(); w.limits.rtcUp(); w.run(250)
        assertEquals("the guard has to know as well", "guard answer 1000500 0 1/0/2", w.events.first())
    }

    @Test fun `offers only a call that has the phone to itself`() {
        for (p in listOf(
            PhoneState(ringing = INCOMING, other = INCOMING), PhoneState(ringing = INCOMING, other = ACTIVE), PhoneState(ringing = INCOMING, app = true),
            PhoneState(ACTIVE, ringing = WAITING), PhoneState(0, HOLDING, INCOMING), PhoneState(DIALING), PhoneState(ringing = 9), PhoneState(ringing = DISCONNECTING),
        )) {
            w.fake.now = p
            w.run(3_000)
            assertEquals("$p", 0, offers.size)
        }
        state(ringing = WAITING); w.run(500)
        assertEquals("the other one has hung up", 1, offers.size)
    }

    @Test fun `gives the number a second, and sends it later if it comes at last`() {
        w.fake.number = ""
        state(ringing = INCOMING)
        w.run(1_250)
        assertEquals(0, offers.size)
        w.run(250)
        assertEquals("", offers.single().getString("number"))
        w.run(5_000)
        w.fake.number = "+8613800138000"
        w.run(5_000)
        assertEquals(listOf("", "+8613800138000"), offers.map { it.getString("number") })
        assertEquals("the same call", 1, offers.map { it.getString("callId") to it.getLong("at") }.distinct().size)
        assertTrue("$offers", offers.all { it.getInt("sim") == 2 })
    }

    @Test fun `says when it began to ring, even if that was during another call`() {
        w.talk()
        state(ACTIVE, ringing = WAITING); w.run(30_000)
        state(ringing = WAITING)
        w.run(2_500)
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals(32_000.0, (System.currentTimeMillis() - offers.single().getLong("at")).toDouble(), 1_500.0)
        assertEquals(0, happened("press"))
    }

    @Test fun `offers it although nobody knows the SIM`() {
        w.fake.cards = emptyList()
        ring()
        assertFalse(offers.single().has("sim"))
    }

    @Test fun `is not busy because of a call that it offers`() {
        ring()
        w.bridge.sayHello()
        assertNull("nothing has changed", busy)
        state(ringing = INCOMING, other = ACTIVE); w.bridge.sayHello()
        assertEquals(true, busy)
        ring()
        w.bridge.sayHello()
        assertEquals(false, busy)
        state(ACTIVE); w.run(500)
        assertEquals(true, busy)
        state(); w.run(500); w.bridge.sayHello()
        assertEquals(false, busy)
    }

    @Test fun `corrects a hello that came before the offer`() {
        w.fake.number = ""
        state(ringing = INCOMING); w.run(500)
        w.bridge.sayHello()
        assertEquals(true, busy)
        w.run(1_000)
        assertEquals(listOf("phone.hello", "phone.hello", "call.incoming"), w.sent.map { it.getString("type") })
        assertEquals(false, busy)
    }

    @Test fun `takes no other call as long as one rings`() {
        ring()
        for (mode in listOf("sim", "test")) {
            w.start(mode, id = mode)
            assertEquals(listOf("ended/phone_busy"), w.states(mode))
        }
        state(); w.run(500)
        w.start()
        assertEquals("nobody knows yet what has become of it", listOf("ended/phone_busy"), w.states())
        assertEquals(emptyList<String>(), w.events)
    }

    @Test fun `is idle only if nothing at all is on`() {
        assertTrue(w.bridge.idle)
        state(ACTIVE)
        assertFalse("somebody else's call", w.bridge.idle)
        state(ringing = INCOMING)
        assertFalse("it has not been offered yet", w.bridge.idle)
        ring()
        state(); w.run(500)
        assertFalse("nobody knows yet what has become of it", w.bridge.idle)
        w.run(1_500)
        assertTrue(w.bridge.idle)
        for (step in Step.entries) {
            val id = at(step)
            assertFalse("$step", w.bridge.idle)
            w.hangUp(id)
            w.run(3_000)
            assertTrue("$step", w.bridge.idle)
        }
        w.start("test")
        assertFalse(w.bridge.idle)
    }

    @Test fun `offers it again right behind every hello`() {
        for (step in untouched + Step.ASKED) {
            val id = at(step)
            repeat(2) {
                w.sent.clear()
                w.bridge.connected()
                assertEquals("$step", listOf("phone.hello", "call.incoming"), w.sent.map { it.getString("type") })
                assertEquals(id, this.id)
            }
        }
        val id = at(Step.ON)
        w.sent.clear()
        w.bridge.connected()
        assertEquals("not a second time once it is on", listOf("phone.hello", "call.state"), w.sent.map { it.getString("type") })
        assertEquals(listOf("active"), w.states(id))
    }

    @Test fun `makes up for a connection that was away`() {
        w.online = false
        ring()
        assertTrue(w.bridge.offering)
        w.online = true
        w.bridge.connected()
        assertEquals(1, offers.size)

        w.online = false
        state(); w.fake.fate = "missed"; w.run(2_000)
        assertFalse(w.bridge.offering)
        back()
        assertEquals(listOf("phone.hello", "call.missed", "call.state"), types)
        assertEquals("ended/missed", w.sent.last().let { it.getString("state") + "/" + it.getString("reason") })
    }

    @Test fun `tells later who has called while there was no connection`() {
        w.talk()
        w.online = false
        state(); w.run(2_000)
        w.fake.number = "95588"
        ring()
        state(); w.fake.fate = "missed"; w.run(3_000)
        ring()
        state(); w.fake.fate = "taken"; w.run(3_000)
        assertFalse(w.bridge.offering)
        back()
        assertEquals("nothing about the one that somebody has answered", listOf("phone.hello", "call.missed", "call.state"), types)
        val m = w.sentOf("call.missed").single()
        assertEquals("95588" to 2, m.getString("number") to m.getInt("sim"))
        assertEquals("the server still waits for the end of this one", listOf("ended/remote_hangup"), w.states())
    }

    @Test fun `repeats a missed call until the server knows of it`() {
        fun miss(): String { ring(); state(); w.fake.fate = "missed"; w.run(1_500); return id }
        val first = miss()
        assertEquals("before the end", listOf("call.incoming", "call.missed", "call.state"), types)
        assertEquals("the same call", offers.single().put("type", "").toString(), w.sentOf("call.missed").single().put("type", "").toString())
        val second = miss()
        w.receive("call.noted", "callId" to first)
        w.receive("call.noted", "callId" to "c1")
        repeat(2) {
            back()
            assertEquals(listOf(second), missed)
        }
        w.receive("call.noted", "callId" to second)
        back()
        assertEquals(emptyList<String>(), missed)

        w.online = false
        repeat(120) { ring(); state(); w.run(1_500) }
        back()
        assertEquals("only so many", 100 to 100, missed.size to missed.distinct().size)
    }

    @Test fun `stops the ringing if it is told to`() {
        ring()
        w.receive("call.silence", "callId" to "c1")
        assertEquals(emptyList<String>(), w.events)
        w.receive("call.silence", "callId" to id)
        assertEquals(listOf("ringer off"), w.events)
        state(); w.run(5_000)
        w.receive("call.silence", "callId" to id)
        assertEquals(listOf("ringer off"), w.events)
    }

    // ---- over

    @Test fun `one look without it can be wrong`() {
        ring()
        w.fake.fate = "missed"
        repeat(2) {
            state(); w.run(500)
            ring(); w.run(5_000)
        }
        assertEquals(1, offers.size)
        assertEquals(emptyList<String>(), w.states(id))
        state(); w.run(1_000)
        assertEquals(listOf("ended/missed"), w.states(id))
        assertFalse(w.bridge.offering)
    }

    @Test fun `asks the call log what has become of it`() {
        for (fate in listOf("missed", "rejected", "taken")) {
            ring()
            state(); w.run(1_000)
            assertEquals(emptyList<String>(), w.states(id))
            w.fake.fate = fate
            w.run(500)
            assertEquals(listOf("ended/$fate"), w.states(id))
            w.fake.fate = null
            w.run(2_000)
        }
        ring()
        state(); w.run(1_500)
        assertEquals("not for ever", emptyList<String>(), w.states(id))
        w.run(500)
        assertEquals(listOf("ended/missed"), w.states(id))
    }

    @Test fun `leaves it to somebody who answers at the phone`() {
        for (taken in listOf(PhoneState(ACTIVE), PhoneState(0, HOLDING), PhoneState(DIALING, HOLDING), PhoneState(ACTIVE, ringing = WAITING))) {
            w = World()
            ring()
            w.fake.now = taken
            w.run(500)
            assertEquals(listOf("ended/taken"), w.states(id))
            assertEquals(true, busy)
            w.hangUp(id)
            w.run(60_000)
            assertEquals(emptyList<String>(), w.events)
        }
    }

    @Test fun `does not take what somebody dials right after it for it`() {
        ring()
        w.fake.fate = "rejected"
        state(DIALING); w.run(1_000)
        assertEquals(listOf("ended/rejected"), w.states(id))
    }

    @Test fun `knows nothing better as long as nobody can look`() {
        ring()
        w.fake.now = null
        w.run(8_000)
        ring()
        assertEquals(1, offers.size)
        assertEquals(emptyList<String>(), w.states(id))
    }

    @Test fun `offers the next call with an id of its own`() {
        ring()
        val first = id
        w.fake.fate = "missed"
        state(); w.run(1_500)
        ring()
        assertNotEquals("the same caller again at once", first, id)
        val second = id
        w.fake.number = "95588"         // and another one in the place of that, without a pause that anybody has seen
        w.run(2_000)
        assertEquals(listOf("ended/missed"), w.states(second))
        assertEquals("95588", offers.last().getString("number"))
        assertEquals(3, offers.size)
    }

    @Test fun `does not offer the next call under the number of the last one`() {
        state(ringing = INCOMING, other = INCOMING); w.run(1_000)
        state(); w.run(1_500)
        w.fake.number = ""
        state(ringing = INCOMING); w.run(1_250)
        assertEquals("it is not there yet", 0, offers.size)
        w.fake.number = "95588"; w.run(500)
        assertEquals("95588", offers.single().getString("number"))
    }

    // ---- declining

    @Test fun `declines with the end-call key until it does not ring any more`() {
        ring()
        w.fake.onPress = {}
        w.hangUp(id, "rejected")
        assertEquals("at once", 1, happened("press"))
        answer()
        w.run(3_000)
        assertEquals("nobody answers what has been declined", 3 to false, happened("press") to w.limits.running)
        state(ringing = DISCONNECTING); w.run(3_000)
        assertEquals("on its way out", 3, happened("press"))
        assertEquals(emptyList<String>(), w.states(id))
        state(); w.run(1_000)
        assertEquals("nobody has to ask why", listOf("ended/rejected"), w.states(id))
        assertEquals(3, w.events.size)
    }

    @Test fun `tries again soon if the key does not get through`() {
        ring()
        w.fake.keyWorks = false
        w.hangUp(id)
        w.run(1_000)
        assertEquals(3, happened("press"))
        w.fake.keyWorks = true
        w.run(1_500)
        assertEquals(4, happened("press"))
        assertEquals(listOf("ended/rejected"), w.states(id))
    }

    @Test fun `presses nothing if the key would hit another call`() {
        for (p in listOf(PhoneState(ringing = INCOMING, other = INCOMING), PhoneState(ringing = INCOMING, other = ACTIVE), PhoneState(ringing = INCOMING, app = true))) {
            w = World()
            ring()
            w.fake.now = p
            w.hangUp(id)
            assertEquals("$p", listOf("ended/rejected"), w.states(id))
            w.run(5_000)
            state(ringing = INCOMING); w.run(20_000)
            assertEquals("the owner does not want it", 1, offers.size)
            assertEquals(emptyList<String>(), w.events)
            state(); w.run(2_000)
            ring()
            assertEquals("but may want the next one", 2, offers.size)
        }
    }

    @Test fun `does not press blind`() {
        ring()
        w.fake.now = null
        w.hangUp(id)
        w.run(5_000)
        assertEquals(0, happened("press"))
        ring()
        assertEquals(1, happened("press"))
    }

    @Test fun `leaves a call alone that was answered just before it could be declined`() {
        ring()
        state(ACTIVE)
        w.hangUp(id)
        w.run(60_000)
        assertEquals(listOf("ended/taken"), w.states(id))
        assertEquals(0, happened("press"))
        ring()
        w.fake.onPress = {}
        w.hangUp(id)
        state(ACTIVE); w.run(60_000)
        assertEquals(1, happened("press"))
        assertEquals(listOf("ended/taken"), w.states(id))
    }

    @Test fun `rings on if it is not the owner who ends it`() {
        for (step in untouched) for (reason in listOf("rtc_failed", "client_lost", "error")) {
            val id = at(step)
            w.hangUp(id, reason)
            assertEquals("$step", listOf("ended/$reason"), w.states(id))
            assertFree(step)
            w.guard.ready = true
            w.run(500)
            assertNotEquals("$step", id, this.id)
            assertEquals("$step", emptyList<String>(), touched)
            answer(); w.limits.rtcUp(); w.run(500)
            assertEquals("$step", listOf("active"), w.states(this.id))
        }
        for (step in listOf(Step.ASKED, Step.ON)) {
            val id = at(step)
            w.hangUp(id, "client_lost")
            assertEquals("$step: nobody would be there", 1, happened("press"))
            w.run(2_000)
            assertEquals("$step", "ended/client_lost", w.states(id).last())
        }
    }

    // ---- answering

    @Test fun `answers for the owner, and then it is a call like any other`() {
        ring()
        answer()
        assertEquals(id, w.remembered)
        w.run(5_000)
        assertEquals("not before WebRTC is connected", emptyList<String>(), w.events)
        w.limits.rtcUp()
        w.run(250)
        assertEquals(listOf("guard answer 1000500 0", "silence", "answer", "guard line seen 1005750", "answered"), w.events)
        assertEquals(1_000_500L, w.limits.line!!.dialedAt)
        w.run(2_000)
        assertEquals(1, happened("audio"))
        assertEquals("nobody hears the room", true, w.sentOf("call.phoneMic").single().getBoolean("muted"))
        assertTrue(w.sentOf("call.state").single().has("activeAt"))
        assertEquals(1, offers.size)
        w.hangUp(id)
        w.run(1_000)
        assertEquals(listOf("active", "ended/local_hangup"), w.states(id))
        assertEquals(listOf("press", "close", "guard over", "restore", "guard done"), w.events.takeLast(5))
        assertFree()
        assertFalse(w.bridge.offering)
        w.run(60_000)
        assertEquals(1 to 1, offers.size to happened("press"))
    }

    @Test fun `negotiates with whoever has answered, and with nobody before that`() {
        ring()
        offer("too early"); candidate("too early")
        assertEquals(emptyList<String>(), w.events)
        answer()
        assertEquals(listOf("stun:h"), w.servers.single().urls)
        offer("A"); candidate("a")
        assertEquals(listOf("offer A", "candidate a"), w.events)
        assertEquals(listOf("answer to A"), w.sentOf("rtc.answer").map { it.getString("sdp") })
        w.limits.rtcUp(); w.run(2_000)
        w.limits.rtcDown()
        offer("B"); candidate("b")
        assertEquals("the page comes from another network now", listOf("offer B", "candidate b"), w.events.takeLast(2))
        assertEquals(listOf(id, "answer to B"), w.sentOf("rtc.answer").last().let { listOf(it.getString("callId"), it.getString("sdp")) })
        w.limits.rtcUp(); w.run(60_000)
        assertEquals(listOf("active"), w.states(id))
        w.fake.onPress = {}
        w.hangUp(id)
        val events = w.events.size
        offer("C"); candidate("c")
        assertEquals("while it is being hung up", events, w.events.size)
    }

    @Test fun `is asked twice and answers once`() {
        ring()
        answer(); answer()
        w.run(500)
        answer()
        w.limits.rtcUp()
        w.run(1_000)
        answer()
        w.run(1_000)
        assertEquals(1, happened("answer"))
        assertEquals(listOf("active"), w.states(id))
        w.receive("call.answer", "callId" to "c1")
        assertEquals(1, happened("answer"))
    }

    /** The server cannot know what has got lost with the connection, so it says everything again behind the `call.incoming`. */
    @Test fun `loses the connection right after the answer, and connects once`() {
        val said = listOf({ answer() }, { offer("A") }, { candidate("a") })
        for (arrived in 0..3) for (connected in listOf(false, true)) {
            if (connected && arrived < 3) continue
            w = World()
            ring()
            said.take(arrived).forEach { it() }
            w.online = false
            w.limits.socketDown()
            w.fake.onAnswer = {}
            if (connected) w.limits.rtcUp()
            w.run(3_000)
            w.sent.clear()
            w.online = true
            w.limits.socketUp()
            w.bridge.connected()
            assertEquals(listOf("phone.hello", "call.incoming"), w.sent.map { it.getString("type") })
            said.forEach { it() }
            assertEquals("$arrived", 1, happened("offer A"))
            assertEquals("$arrived: the page needs them, and may not have them", setOf("rtc.ice", "rtc.answer"), w.sent.drop(2).map { it.getString("type") }.toSet())
            w.limits.rtcUp()
            w.run(500)
            state(ACTIVE); w.run(60_000)
            assertEquals("$arrived", 1, happened("answer"))
            assertEquals("$arrived", listOf("active"), w.states(id))
            assertEquals("$arrived", 1, w.sentOf("rtc.answer").size)
            assertEquals("$arrived", 1, offers.size)
        }
    }

    @Test fun `leaves the call alone if WebRTC does not connect, and offers it again`() {
        ring()
        answer()
        val first = id
        w.run(10_000)
        answer(); offer("A")
        w.run(4_750)
        assertEquals("nothing of that gives it more time", 1, offers.size)
        w.run(250)
        assertEquals(listOf("ended/rtc_failed"), w.states(first))
        assertFree()
        w.run(500)
        assertNotEquals(first, id)
        val second = id
        answer()
        w.limits.rtcFailed()
        w.run(250)
        assertEquals("at once", listOf("ended/rtc_failed"), w.states(second))
        w.run(500)
        assertEquals(emptyList<String>(), touched)
        answer(); w.limits.rtcUp(); w.run(500)
        assertEquals("and this time it works", listOf("active"), w.states(id))
        assertEquals(3, offers.map { it.getString("callId") }.distinct().size)
    }

    @Test fun `does not answer without its guard`() {
        w.guard.ready = false
        ring()
        answer()
        w.limits.rtcUp()
        val first = id
        w.run(9_750)
        assertEquals(emptyList<String>(), w.states(first))
        w.run(250)
        assertEquals(listOf("ended/error"), w.states(first))
        w.run(500)
        assertNotEquals(first, id)
        w.guard.ready = true
        w.guard.works = false
        answer(); w.limits.rtcUp(); w.run(250)
        assertEquals(listOf("ended/error"), w.states(id))
        assertEquals(emptyList<String>(), touched)
        assertFree()
    }

    @Test fun `waits for a look before it answers`() {
        for ((p, ms) in listOf(null to 5_000L, PhoneState() to 250L)) {
            w = World()
            ring()
            answer(); w.limits.rtcUp()
            w.fake.now = p
            w.run(ms)
            assertEquals("$p", emptyList<String>(), w.states(id) + touched)
            state(ringing = INCOMING); w.run(250)
            assertEquals(listOf("active"), w.states(id))
        }
        w = World()
        ring()
        answer(); w.limits.rtcUp()
        w.fake.now = null
        w.run(10_000)
        assertEquals(listOf("ended/error"), w.states(id))
        assertEquals(emptyList<String>(), touched)
    }

    @Test fun `touches nothing if there is another call by then`() {
        for (p in listOf(
            PhoneState(ringing = INCOMING, other = INCOMING), PhoneState(ringing = INCOMING, other = ACTIVE), PhoneState(ringing = INCOMING, app = true),
        )) {
            val id = at(Step.CONNECTING)
            w.fake.now = p
            w.run(1_000)
            assertEquals("no reason to give up as long as nothing is to be done", emptyList<String>(), w.states(id))
            w.limits.rtcUp()
            w.run(250)
            assertEquals("$p", listOf("ended/phone_busy"), w.states(id))
            assertEquals(emptyList<String>(), touched)
            assertFree(p)
        }
        assertEquals("it still rings", emptyList<String>(), missed)
    }

    @Test fun `the caller can give up at any time`() {
        for (step in Step.values()) {
            val id = at(step)
            w.fake.fate = "missed"
            state(); w.run(3_000)
            assertEquals("$step", if (step == Step.ON) "ended/remote_hangup" else "ended/missed", w.states(id).last())
            assertEquals("$step", if (step == Step.ON) emptyList() else listOf(id), missed)
            w.run(60_000)
            assertEquals("$step", 0, happened("press"))
            assertFree(step)
            assertFalse(w.bridge.offering)
            assertEquals(if (step == Step.OFFERED) null else "guard done", w.events.lastOrNull())
        }
    }

    @Test fun `somebody can answer at the phone at any time`() {
        for (step in untouched) {
            val id = at(step)
            state(ACTIVE); w.run(500)
            assertEquals("$step", listOf("ended/taken"), w.states(id))
            assertFree(step)
            w.limits.rtcUp()
            w.guard.ready = true
            w.hangUp(id)
            w.run(60_000)
            assertEquals("$step", emptyList<String>(), touched)
        }
        val id = at(Step.ASKED)
        state(ACTIVE); w.run(500)
        assertEquals("who can tell the difference", listOf("active"), w.states(id))
    }

    @Test fun `somebody can decline at the phone at any time`() {
        for (step in untouched + Step.ASKED) {
            val id = at(step)
            w.fake.fate = "rejected"
            state(ringing = DISCONNECTING); w.run(500)
            state(); w.run(2_000)
            assertEquals("$step", listOf(if (step == Step.ASKED) "ended/missed" else "ended/rejected"), w.states(id))
            assertEquals("$step", 0, happened("press"))
            assertFree(step)
        }
    }

    @Test fun `the owner can think better of it at any time`() {
        for (step in Step.values()) {
            val id = at(step)
            val answers = happened("answer")
            w.fake.onPress = {}
            w.hangUp(id)
            assertEquals("$step", 1, happened("press"))
            assertTrue("$step", w.media.closed)
            assertFalse("$step", "close" in w.events && w.events.indexOf("close") < w.events.indexOf("press"))
            w.limits.rtcUp()
            w.guard.ready = true
            w.run(1_500)
            assertEquals("$step: nothing that comes now can answer it", answers, happened("answer"))
            assertEquals("$step", 2, happened("press"))
            assertEquals("$step: it is not over yet", if (step == Step.ON) listOf("active") else emptyList(), w.states(id))
            state(); w.run(2_000)
            assertEquals("$step", if (step in untouched) "ended/rejected" else "ended/local_hangup", w.states(id).last())
            w.run(60_000)
            assertEquals("$step", 2, happened("press"))
            assertFree(step)
            assertFalse(w.bridge.offering)
            assertEquals(1, offers.size)
        }
    }

    @Test fun `the server can be gone for good at any time`() {
        for (step in Step.values()) {
            val id = at(step)
            w.online = false
            w.limits.socketDown()
            w.run(35_000)
            assertEquals("$step", if (step in untouched) 0 else 1, happened("press"))
            assertFree(step)
            assertEquals("$step: the phone rings on", step in untouched, w.bridge.offering)
            w.sent.clear()
            w.online = true
            w.bridge.connected()
            assertEquals("$step", when (step) {
                Step.OFFERED -> emptyList()
                Step.CONNECTING -> listOf("ended/rtc_failed")
                Step.CONNECTED, Step.ASKED -> listOf("ended/error")
                Step.ON -> listOf("ended/phone_lost")
            }, w.states(id))
            assertEquals("$step", if (step == Step.OFFERED) listOf(id) else emptyList(), offers.map { it.getString("callId") }.filter { it == id })
        }
    }

    @Test fun `a daemon that has died before it could answer is followed by one that offers the call anew`() {
        w = World(unfinished = "old")
        ring()
        w.sent.clear()
        w.bridge.connected()
        assertEquals(listOf("phone.hello", "call.state", "call.incoming"), w.sent.map { it.getString("type") })
        assertEquals(listOf("ended/error"), w.states("old"))
    }

    // ---- Android has been asked to answer

    @Test fun `it is not over because it is not to be seen for a moment`() {
        val id = at(Step.ASKED)
        state(); w.run(1_250)
        state(ACTIVE); w.run(250)
        assertEquals(listOf("active"), w.states(id))
    }

    @Test fun `takes the call key if nothing comes of it`() {
        val id = at(Step.ASKED)
        w.fake.onCallKey = { state(ACTIVE) }
        w.run(2_500)
        assertEquals(0, happened("call key"))
        w.run(250)
        assertEquals(1, happened("call key"))
        w.run(5_000)
        assertEquals(listOf("active"), w.states(id))
        assertEquals("once", listOf("silence", "answer", "call key"), touched)
    }

    @Test fun `but only if it still rings, and nothing else is there`() {
        for (p in listOf(PhoneState(), PhoneState(ringing = DISCONNECTING), PhoneState(ringing = INCOMING, other = INCOMING))) {
            at(Step.ASKED)
            w.fake.now = p
            w.run(4_000)
            assertEquals("$p", 0, happened("call key"))
        }
        at(Step.ASKED)
        w.run(2_500)
        w.fake.now = null
        w.run(2_000)
        assertEquals("who knows what is there by now", 0, happened("call key"))
        at(Step.ASKED)
        w.fake.callKeyWorks = false
        w.run(3_000)
        assertEquals("tries again if it did not get through", 2, happened("call key"))
    }

    @Test fun `gives up after ten seconds and leaves nothing behind`() {
        val id = at(Step.ASKED)
        w.fake.onPress = {}
        w.run(9_500)
        assertEquals("the call key did not help", 1 to 0, happened("call key") to happened("press"))
        w.run(250)
        assertEquals(1, happened("press"))
        state(ACTIVE); w.run(1_500)
        assertEquals("on at last, and nobody is there", 2, happened("press"))
        assertEquals("the server knows better", emptyList<String>(), w.states(id))
        state(); w.run(1_000)
        assertEquals(listOf("ended/error"), w.states(id))
    }

    @Test fun `it can also be the command that does not come back`() {
        ring()
        w.fake.onAnswer = { w.time += 3_000 }           // as long as it may take
        w.fake.onCallKey = { state(ACTIVE) }
        answer(); w.limits.rtcUp()
        w.run(500)
        assertEquals(listOf("silence", "answer", "call key"), touched)
        assertEquals(listOf("active"), w.states(id))
    }

    @Test fun `lets a second caller ring, and goes on when that one has given up`() {
        val id = at(Step.ASKED)
        state(ringing = INCOMING, other = INCOMING); w.run(4_000)
        assertEquals("nobody knows which one a key would hit", listOf("silence", "answer"), touched)
        w.hangUp(id)
        w.run(2_000)
        assertEquals(0, happened("press"))
        state(ringing = INCOMING); w.run(250)
        assertEquals(1, happened("press"))
        w.run(2_000)
        assertEquals(listOf("ended/local_hangup"), w.states(id))
    }

    @Test fun `offers the second caller once its own call is over`() {
        at(Step.ON)
        state(ACTIVE, ringing = WAITING); w.run(5_000)
        assertEquals(1, offers.size)
        w.fake.onPress = { state(ringing = WAITING) }
        w.hangUp(id)
        val first = id
        w.run(1_500)
        assertEquals(listOf("active", "ended/local_hangup"), w.states(first))
        assertEquals("they still ring", 2 to 1, offers.size to happened("press"))
        answer(); w.run(500)
        assertEquals("the connection of the last call does not count", 1, happened("answer"))
        w.limits.rtcUp(); w.run(250)
        assertEquals(listOf("active"), w.states(id))
    }

    @Test fun `gives way to somebody at the phone who takes the second call`() {
        val id = at(Step.ON)
        state(ACTIVE, ringing = WAITING); w.run(2_000)
        state(ACTIVE, HOLDING); w.run(1_000)
        assertEquals(listOf("active", "ended/remote_hangup"), w.states(id))
        assertEquals(1, happened("restore"))
        w.run(60_000)
        assertEquals(0, happened("press"))
        state(DISCONNECTING, HOLDING); w.run(500)
        state(ACTIVE); w.run(3_000)
        assertEquals("ours has come back, and nobody is there", 1, happened("press"))
    }

    @Test fun `gives way to a call in another app, and ends its own once that is over`() {
        val id = at(Step.ASKED)
        state(ringing = INCOMING, app = true); w.run(500)
        assertEquals(listOf("ended/phone_busy"), w.states(id))
        assertEquals("they need the sound", 1, happened("restore"))
        w.run(5_000)
        assertEquals(0, happened("press"))
        state(ringing = INCOMING); w.run(250)
        assertEquals(1, happened("press"))
        w.run(2_000)
        assertFalse(w.limits.running)
        assertEquals("told once", 1, w.states(id).size)
    }

    @Test fun `leaves alone what comes in the place of its call`() {
        val id = at(Step.ASKED)
        w.fake.number = "95588"         // ours has gone, and here is the next one
        w.run(2_000)
        assertEquals(listOf("ended/missed"), w.states(id))
        assertEquals(listOf("silence", "answer"), touched)
        assertEquals("and that is offered", 2 to "95588", offers.size to offers.last().getString("number"))
    }

    @Test fun `leaves the next one to somebody at the phone, however quick they are`() {
        val id = at(Step.ASKED)
        state(); w.run(250)
        w.fake.number = "95588"
        state(ringing = INCOMING); w.run(500)
        state(ACTIVE); w.run(5_000)
        assertEquals(listOf("ended/phone_busy"), w.states(id))
        w.run(60_000)
        assertEquals(listOf("silence", "answer"), touched)
        assertFalse(w.limits.running)
    }

    @Test fun `asks the call log if nobody could look for a while`() {
        for ((ended, states, presses) in listOf(Triple(true, listOf("ended/missed"), 0), Triple(false, listOf("active", "ended/local_hangup"), 1))) {
            val id = at(Step.ASKED)
            w.fake.now = null
            w.run(5_000)
            w.fake.ended = ended        // then somebody else has called since, and was answered at the phone
            state(ACTIVE); w.run(1_000)
            w.hangUp(id)
            w.run(2_000)
            assertEquals(states, w.states(id))
            assertEquals(presses, happened("press"))
        }
    }

    @Test fun `opens the sound without waiting if the phone has been ready for it for a while`() {
        /** How long after the call is on. Its audio mode comes with the answer, [ahead] of that. */
        fun opens(ahead: Long, again: Boolean = false): Long {
            w = World()
            w.inCallMode = false
            w.fake.onAnswer = {}
            ring(); answer(); w.limits.rtcUp(); w.run(500)
            w.inCallMode = true; w.bridge.keepSilent()
            w.run(ahead)
            if (again) for (mode in listOf(false, true)) { w.inCallMode = mode; w.bridge.keepSilent() }
            state(ACTIVE)
            val on = w.time
            while (happened("audio") == 0) w.run(250)
            return w.time - on
        }
        assertEquals(listOf(750L, 500L, 250L, 250L), listOf(0L, 250L, 500L, 5_000L).map { opens(it) })
        assertEquals("the players are stopped after every change", 750L, opens(5_000, again = true))
    }

    @Test fun `keeps the phone silent from the moment it is asked to answer`() {
        fun undone(then: () -> Unit): Boolean {
            w.media.silent = false
            then()
            return w.media.silent
        }
        at(Step.CONNECTING)
        assertFalse("it only rings, and that is not to be changed", undone { w.bridge.keepSilent(); w.run(250) })
        at(Step.ASKED)
        assertTrue(undone { w.run(250) })
        assertTrue("as soon as Telecom has set its mode", undone { w.bridge.keepSilent() })
        state(ACTIVE); w.run(1_000)
        assertTrue(undone { w.run(250) })
        state(); w.run(3_000)
        w.bridge.keepSilent()
        assertFalse(w.media.silent)
    }

    @Test fun `hangs up when WebRTC stays away`() {
        val id = at(Step.ON)
        w.limits.rtcDown()
        w.run(11_750)
        assertEquals(0, happened("press"))
        w.run(1_000)
        assertEquals(1, happened("press"))
        assertEquals("ended/rtc_failed", w.states(id).last())
    }

    @Test fun `logs no number`() {
        ring()
        answer(); w.limits.rtcUp(); w.run(1_000)
        w.hangUp(id); w.run(2_000)
        assertTrue(log.toString(), "*********00" in log.toString())
        assertFalse(log.toString(), "1380013" in log.toString())
    }
}
