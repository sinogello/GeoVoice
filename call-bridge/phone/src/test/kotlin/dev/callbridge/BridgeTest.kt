package dev.callbridge

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.PrintStream

class BridgeTest {
    private val w = World()
    private val log = ByteArrayOutputStream()

    @Before fun catchLog() { Log.out = PrintStream(log, true) }
    @After fun releaseLog() { Log.out = System.out }

    private fun state(foreground: Int = 0, background: Int = 0, ringing: Int = 0, app: Boolean = false) {
        w.fake.now = PhoneState(foreground, background, ringing, app)
    }
    private fun happened(what: String) = w.events.count { it == what }
    private fun before(first: String, second: String) = assertTrue(
        "$first before $second in ${w.events}", w.events.indexOfFirst { it.startsWith(first) } in 0 until w.events.indexOf(second),
    )

    @Test fun `places a call and follows it`() {
        w.start(number = "139 0000 1234")
        assertEquals("c1", w.remembered)
        w.run(5_000)
        assertEquals(0, happened("dial 13900001234"))
        w.limits.rtcUp()
        w.run(250)
        assertEquals(1, happened("dial 13900001234"))
        before("guard dial", "dial 13900001234")
        before("silence", "dial 13900001234")
        state(PhoneState.DIALING); w.run(1_000)
        state(PhoneState.ALERTING); w.run(1_000)
        state(PhoneState.ACTIVE); w.run(5_000)
        assertEquals(1, happened("audio"))
        assertEquals(listOf("guard line seen 1005500"), w.events.filter { it.startsWith("guard line") })
        assertEquals(false, w.sentOf("call.phoneMic").single().getBoolean("muted"))
        assertTrue(w.sentOf("call.stats").size in 5..7)
        state(); w.run(2_000)
        assertEquals(listOf("connecting", "dialing", "ringing", "active", "ended/remote_hangup"), w.states())
        assertEquals(0, happened("press"))
        assertEquals(listOf("close", "guard over", "restore", "guard done"), w.events.takeLast(4))
        assertNull(w.remembered)
        assertFalse(w.ticking || w.limits.running)
        assertNull(w.limits.line)
        assertTrue(log.toString(), "挂断代码：510" in log.toString())
    }

    @Test fun `keeps the phone silent from dialling until the line is free`() {
        fun undone(then: () -> Unit): Boolean {
            w.media.silent = false          // Android has set the volume
            then()
            return w.media.silent
        }
        w.start()
        w.run(1_000)
        w.bridge.keepSilent()
        assertFalse("nothing to hear yet", w.media.silent)
        w.limits.rtcUp()
        w.run(250)
        w.inCallMode = false
        assertTrue("while the phone is still looking for the network", undone { w.run(250) })
        state(PhoneState.DIALING); assertTrue(undone { w.run(250) })
        state(PhoneState.ALERTING); assertTrue(undone { w.run(250) })
        assertEquals("before the audio is open", 0, happened("audio"))
        w.inCallMode = true
        state(PhoneState.ACTIVE); w.run(1_000)
        assertEquals(1, happened("audio"))
        assertTrue(undone { w.run(250) })
        assertTrue("not only with the next tick, if the audio mode has changed", undone { w.bridge.keepSilent() })
        w.fake.onPress = {}
        w.hangUp()
        assertTrue("while it is being hung up", undone { w.run(250) })
        state(PhoneState.DISCONNECTING); assertTrue(undone { w.run(250) })
        state(); assertTrue("during the end tone", undone { w.run(250) })
        w.run(1_000)
        w.bridge.keepSilent()
        assertFalse(w.media.silent)
    }

    @Test fun `gives the sound back if nothing was dialled`() {
        w.guard.works = false
        w.start(); w.limits.rtcUp(); w.run(250)
        assertEquals(listOf(1, 1), listOf(happened("silence"), happened("restore")))
        w.guard.works = true
        w.fake.dialled = Dial.REFUSED
        w.start(id = "c2"); w.limits.rtcUp(); w.run(250)
        assertEquals(listOf(2, 2), listOf(happened("silence"), happened("restore")))
        w.run(1_000)
        assertFalse(w.media.silent)
    }

    @Test fun `tells the page about the answer before it looks after the audio`() {
        var told = emptyList<String>()
        w.media.onAnswered = { told = w.states() }
        w.talk()
        assertEquals("active", told.last())
    }

    @Test fun `tells the page about the end before it closes the audio`() {
        var told = emptyList<String>()
        w.media.onClose = { told = w.states() }
        w.talk()
        state(); w.run(2_000)
        assertEquals("ended/remote_hangup", told.last())
    }

    @Test fun `dials nothing without WebRTC`() {
        w.start()
        w.run(14_750)
        assertEquals(listOf("connecting"), w.states())
        w.run(250)
        assertEquals(listOf("connecting", "ended/rtc_failed"), w.states())
        assertFalse(w.events.any { it.startsWith("dial") || it == "press" })
    }

    @Test fun `ends at once if WebRTC fails while connecting`() {
        w.start()
        w.limits.rtcFailed()
        w.run(250)
        assertEquals("ended/rtc_failed", w.states().last())
        assertFalse(w.events.any { it.startsWith("dial") })
    }

    @Test fun `leaves a phone in use alone`() {
        for (busy in listOf(PhoneState(ringing = 5), PhoneState(1), PhoneState(0, 2), PhoneState(app = true))) {
            w.fake.now = busy
            w.start(id = "x$busy")
            assertEquals(listOf("ended/phone_busy"), w.states("x$busy"))
        }
        w.fake.now = null
        w.start(id = "blind")
        assertEquals("cannot tell, so no", listOf("ended/error"), w.states("blind"))
        assertEquals(emptyList<String>(), w.events)
    }

    @Test fun `checks again right before dialling`() {
        w.start()
        state(ringing = PhoneState.INCOMING)
        w.limits.rtcUp()
        w.run(250)
        assertEquals(listOf("connecting", "ended/phone_busy"), w.states())
        assertFalse(w.events.any { it.startsWith("dial") || it == "press" })
    }

    @Test fun `dials from the SIM that the page names`() {
        w.fake.cards = listOf(Sim(2, 0, "A"), Sim(5, 1, "B"))
        w.fake.stale = mapOf(0 to Slot(PhoneState.ACTIVE))
        w.start(sim = 5)
        w.limits.rtcUp()
        w.run(250)
        assertEquals(1 to "5", happened("dial 10086") to w.fake.dialledFrom)
        assertEquals("the guard has to know whose call is whose", 1, happened("guard dial 1000250 1 0/1/0"))
    }

    @Test fun `never dials from another SIM than the one that was meant`() {
        val one = listOf(Sim(2, 0, "A"))
        val two = one + Sim(5, 1, "B")
        fun outcome(sim: Int?, cards: List<Sim>?, before: List<Sim>? = two): String {
            val w = World()
            w.fake.cards = before
            w.bridge.sayHello()
            w.start(sim = sim)
            w.fake.cards = cards            // it can be taken out at any time
            w.limits.rtcUp()
            w.run(250)
            assertEquals("the phone keeps its sound", w.fake.dialledFrom != null, "silence" in w.events)
            return w.fake.dialledFrom ?: w.states().last()
        }
        assertEquals("5", outcome(5, two))
        assertEquals("the other one can be back before Android looks", "2", outcome(2, one))
        assertEquals("ended/no_sim", outcome(5, one))
        assertEquals("ended/no_sim", outcome(2, emptyList()))
        assertEquals("ended/no_sim", outcome(5, null, before = one))
        assertEquals("ended/error", outcome(2, null))
        assertEquals("ended/error", outcome(null, null))
        assertEquals("nobody knows which one", "ended/no_sim", outcome(null, two))
        for (sim in listOf(null, 2)) {
            assertEquals("the only one is named as well", "2", outcome(sim, one, before = one))
            assertEquals("nobody could look, so Android takes the only one", "no choice", outcome(sim, null, before = one))
        }
        assertEquals("no choice", outcome(null, emptyList(), before = one))
    }

    @Test fun `dials the mainland with its country code from the SIM of Hong Kong only`() {
        val cards = listOf(Sim(2, 0, "A", country = "cn"), Sim(5, 1, "B", country = "hk"))
        for ((sim, known, dialled) in listOf(
            Triple(5, cards, "+8613800138000"), Triple(2, cards, "13800138000"), Triple(null, cards.drop(1), "+8613800138000"),
        )) {
            val w = World()
            w.fake.cards = known
            w.start(number = "138 0013 8000", sim = sim)
            w.limits.rtcUp()
            w.run(250)
            assertEquals(listOf("dial $dialled"), w.events.filter { it.startsWith("dial") })
        }
        assertTrue("the log says what was typed", "号码 *********00" in log.toString())
    }

    @Test fun `checks the number itself`() {
        w.start(number = "*#06#")
        w.start(number = "+86 110", id = "c2")
        assertEquals(listOf("ended/bad_number"), w.states())
        assertEquals(listOf("ended/emergency_number"), w.states("c2"))
        assertEquals(emptyList<String>(), w.events)
    }

    @Test fun `hangs up first and tidies up when the line is free`() {
        w.talk()
        w.fake.onPress = {}
        w.hangUp()
        before("press", "close")
        assertEquals("not confirmed yet", "active", w.states().last())
        w.run(3_000)
        assertEquals(3, happened("press"))
        assertEquals(0, happened("restore"))
        state(); w.run(1_000)
        assertEquals("ended/local_hangup", w.states().last())
        assertEquals(1, happened("restore"))
        w.run(60_000)
        assertEquals(3, happened("press"))
    }

    @Test fun `tries again at once if the key press does not get through`() {
        w.talk()
        w.fake.keyWorks = false
        w.hangUp()
        w.run(1_000)
        assertEquals(5, happened("press"))
        w.fake.keyWorks = true
        w.run(1_000)
        assertEquals(6, happened("press"))
        assertEquals("ended/local_hangup", w.states().last())
    }

    @Test fun `shuts the bridge when a stranger gets the line`() {
        w.talk()
        state(PhoneState.ACTIVE, ringing = PhoneState.INCOMING); w.run(2_000)
        assertEquals("active", w.states().last())
        state(PhoneState.DISCONNECTING, ringing = PhoneState.INCOMING); w.run(250)
        state(PhoneState.ACTIVE); w.run(250)
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals(1, happened("close"))
        w.run(60_000)
        assertEquals(0, happened("press"))
    }

    @Test fun `catches a call that was given up before it showed up`() {
        w.start()
        w.limits.rtcUp()
        w.run(250)
        w.hangUp()
        w.run(1_000)
        assertEquals(0, happened("press"))
        state(PhoneState.DIALING); w.run(1_000)
        assertEquals(1, happened("press"))
        assertEquals("ended/local_hangup", w.states().last())
        assertEquals(0, happened("audio"))
    }

    @Test fun `does not wait for ever for a call that never shows up`() {
        w.start()
        w.limits.rtcUp()
        w.run(15_500)
        assertEquals("dialing", w.states().last())
        w.run(6_250)
        assertEquals("ended/not_connected", w.states().last())
        w.start(id = "c2")
        assertEquals("still on the lookout", listOf("ended/phone_busy"), w.states("c2"))
        state(PhoneState.DIALING); w.run(1_000)
        assertEquals(1, happened("press"))
        w.start(id = "c3")
        assertEquals(listOf("connecting"), w.states("c3"))
    }

    @Test fun `is done at once if the dial command is turned down`() {
        w.fake.dialled = Dial.REFUSED
        w.start()
        w.limits.rtcUp()
        w.run(250)
        assertEquals("ended/error", w.states().last())
        assertEquals("guard done", w.events.last())
        state(PhoneState.DIALING); w.run(60_000)
        assertEquals("somebody else's", 0, happened("press"))
    }

    @Test fun `stays on the lookout for long if the dial command hangs`() {
        w.fake.dialled = Dial.UNCLEAR
        w.start()
        w.limits.rtcUp()
        w.run(6_500)
        assertEquals("ended/error", w.states().last())
        assertEquals(1, happened("guard line stuck"))
        w.run(60_000)
        state(PhoneState.DIALING); w.run(1_000)
        assertEquals(1, happened("press"))
        assertFalse(w.limits.running)
    }

    @Test fun `hangs up when WebRTC is gone`() {
        w.talk()
        w.limits.rtcDown()
        w.run(11_750)
        w.limits.rtcUp()
        w.run(60_000)
        w.limits.rtcDown()
        w.run(11_750)
        assertEquals(0, happened("press"))
        w.run(1_000)
        assertEquals(1, happened("press"))
        assertEquals("ended/rtc_failed", w.states().last())
    }

    @Test fun `hangs up when the server is gone and says so later`() {
        w.talk()
        w.online = false
        w.limits.socketDown()
        w.run(31_000)
        assertEquals(1, happened("press"))
        assertFalse(w.limits.running)
        w.sent.clear()
        w.online = true
        w.limits.socketUp()
        w.bridge.connected()
        assertEquals(listOf("phone.hello", "call.state"), w.sent.map { it.getString("type") })
        assertEquals(listOf("ended/phone_lost"), w.states())
    }

    @Test fun `hangs up after two hours`() {
        w.talk()
        w.run(2 * 3600_000L - 3_000)
        assertEquals(0, happened("press"))
        w.run(3_000)
        assertEquals("ended/time_limit", w.states().last())
        assertEquals(1, happened("press"))
    }

    @Test fun `goes on after a reconnect`() {
        w.talk()
        val activeAt = w.sentOf("call.state").last().getLong("activeAt")
        w.sent.clear()
        w.bridge.connected()
        w.run(500)
        assertEquals("phone.hello", w.sent.first().getString("type"))
        assertFalse(w.sent.first().getBoolean("busy"))
        assertEquals(listOf("active"), w.states())
        assertEquals(activeAt, w.sentOf("call.state").single().getLong("activeAt"))
        assertEquals(1, w.sentOf("call.phoneMic").size)
        assertEquals(1, happened("answered"))
    }

    @Test fun `one call at a time`() {
        w.talk()
        val events = w.events.size
        w.start(id = "c2")
        w.start(id = "c1")
        assertEquals(listOf("ended/phone_busy"), w.states("c2"))
        w.hangUp("c2")
        w.receive("rtc.offer", "callId" to "c2", "sdp" to "x")
        w.receive("call.phoneMic", "callId" to "c2", "muted" to false)
        assertEquals(events, w.events.size)
        assertEquals("active", w.states().last())
    }

    @Test fun `leaves the phone to somebody who took over`() {
        w.talk()
        state(PhoneState.ACTIVE, PhoneState.HOLDING); w.run(1_000)
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals("they need the microphone", listOf("guard line seen 1000500 taken", "close", "restore"), w.events.takeLast(3))
        assertEquals(true, w.sentOf("phone.hello").last().getBoolean("busy"))
        w.run(600_000)
        state(PhoneState.ACTIVE); w.run(60_000)
        assertEquals(0, happened("press"))
        assertEquals(1, happened("restore"))
        assertFalse(w.media.silent)
        assertEquals("guard done", w.events.last())
    }

    @Test fun `ends its call if that is left behind on hold`() {
        w.talk()
        state(PhoneState.ACTIVE, PhoneState.HOLDING); w.run(1_000)
        state(background = PhoneState.HOLDING); w.run(27_000)
        assertEquals(0, happened("press"))
        w.start(id = "c2")
        assertEquals(listOf("ended/phone_busy"), w.states("c2"))
        w.run(3_000)
        assertEquals(1, happened("press"))
        assertFalse(w.limits.running)
        assertEquals(false, w.sentOf("phone.hello").last().getBoolean("busy"))
    }

    @Test fun `ends its call if Telecom takes it off hold by itself`() {
        w.talk()
        state(PhoneState.ACTIVE, PhoneState.HOLDING); w.run(60_000)
        state(PhoneState.DISCONNECTING, PhoneState.HOLDING); w.run(500)
        state(PhoneState.ACTIVE); w.run(1_500)
        assertEquals("the call log may not know yet", 0, happened("press"))
        w.run(1_500)
        assertEquals(1, happened("press"))
        assertFalse(w.limits.running)
        assertEquals("told once", 1, w.states().count { it.startsWith("ended") })
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals(1, happened("restore"))
    }

    @Test fun `asks the call log whose call is left`() {
        w.talk()
        state(PhoneState.ACTIVE, PhoneState.HOLDING); w.run(60_000)
        w.fake.ended = true         // they changed over to ours, and hung it up
        state(PhoneState.DISCONNECTING, PhoneState.HOLDING); w.run(500)
        state(PhoneState.ACTIVE); w.run(60_000)
        assertEquals(0, happened("press"))
        assertFalse(w.limits.running)
        assertEquals(false to true, w.media.silent to (w.events.last() == "guard done"))
    }

    @Test fun `gives way to a call in another app and then ends its own`() {
        w.talk()
        state(background = PhoneState.HOLDING, app = true); w.run(1_000)
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals("they need the microphone", listOf("close", "restore"), w.events.takeLast(2))
        w.run(600_000)
        assertEquals("the key would end theirs", 0, happened("press"))
        state(background = PhoneState.HOLDING); w.run(1_000)
        assertEquals(1, happened("press"))
        assertFalse(w.limits.running)
        assertEquals("told once", 1, w.states().count { it.startsWith("ended") })
    }

    @Test fun `leaves alone what somebody dials right after its call`() {
        w.start()
        w.limits.rtcUp()
        w.run(250)
        state(PhoneState.DIALING); w.run(1_000)
        state(PhoneState.ALERTING); w.run(2_000)
        state(PhoneState.DISCONNECTING); w.run(500)
        state(); w.run(500)
        state(PhoneState.DIALING); w.run(500)
        assertEquals("ended/remote_hangup", w.states().last())
        assertEquals(listOf("close", "guard over", "restore", "guard done"), w.events.takeLast(4))
        state(PhoneState.ACTIVE); w.run(60_000)
        assertEquals(0, happened("press"))
    }

    @Test fun `a test call dials nothing`() {
        w.start("test", "")
        w.limits.rtcUp()
        w.run(3_000)
        assertEquals(listOf("connecting", "active"), w.states())
        assertEquals(1, happened("audio"))
        assertTrue(w.media.silent)
        w.hangUp()
        assertEquals("ended/local_hangup", w.states().last())
        assertEquals(1, happened("restore"))
        assertFalse(w.media.silent)
        assertFalse(w.events.any { it.startsWith("dial") || it == "press" || it.startsWith("guard dial") })
    }

    @Test fun `a test call gives way to a real one`() {
        w.start("test", "")
        w.limits.rtcUp()
        w.run(3_000)
        state(ringing = PhoneState.INCOMING); w.run(1_000)
        assertEquals("ended/phone_busy", w.states().last())
        assertEquals(1, happened("restore"))
        state(); w.run(2_000)
        w.start("test", "", "c2"); w.limits.rtcUp(); w.run(1_000)
        assertEquals("active", w.states("c2").last())
        state(app = true); w.run(1_000)
        assertEquals("ended/phone_busy", w.states("c2").last())
        assertEquals(0, happened("press"))
    }

    @Test fun `a broken audio path fails a test but not a call`() {
        w.media.problem = "broken"
        w.talk()
        assertEquals("active", w.states().last())
        w.hangUp(); w.run(1_000)
        w.start("test", "", "c2")
        w.limits.rtcUp()
        w.run(500)
        assertEquals("ended/error", w.states("c2").last())
    }

    @Test fun `opens the audio only once the call has settled`() {
        w.inCallMode = false
        w.start()
        w.limits.rtcUp()
        w.run(250)
        state(PhoneState.DIALING); w.run(3_000)
        assertEquals(0, happened("audio"))
        w.inCallMode = true
        w.run(500)
        assertEquals(0, happened("audio"))
        w.run(500)
        assertEquals(1, happened("audio"))
    }

    @Test fun `does not trust the audio mode left by the last call`() {
        w.start()
        w.limits.rtcUp()
        w.run(3_000)
        assertEquals("our call has not shown up yet", 0, happened("audio"))
    }

    @Test fun `passes on the negotiation`() {
        w.start()
        w.receive("rtc.offer", "callId" to "c1", "sdp" to "S")
        w.bridge.message("""{"type":"rtc.ice","callId":"c1","candidate":{"candidate":"C","sdpMid":"0","sdpMLineIndex":0}}""")
        w.bridge.message("garbage")
        assertEquals(listOf("offer S", "candidate C"), w.events)
    }

    @Test fun `reports the microphone as it really is`() {
        w.talk()
        w.sent.clear()
        w.receive("call.phoneMic", "callId" to "c1", "muted" to true)
        w.run(250)
        assertEquals(listOf(true), w.sentOf("call.phoneMic").map { it.getBoolean("muted") })
        w.receive("call.phoneMic", "callId" to "c1", "muted" to true)
        w.run(250)
        assertEquals("every request gets an answer", 2, w.sentOf("call.phoneMic").size)
        w.media.muted = false
        w.run(1_000)
        assertEquals(listOf(true, true, false), w.sentOf("call.phoneMic").map { it.getBoolean("muted") })
    }

    @Test fun `does not dial without its guard`() {
        w.guard.ready = false
        w.start()
        w.limits.rtcUp()
        w.run(9_750)
        assertEquals(listOf("connecting"), w.states())
        w.run(250)
        assertEquals("ended/error", w.states().last())
        w.guard.ready = true
        w.guard.works = false
        w.start(id = "c2")
        w.limits.rtcUp()
        w.run(250)
        assertEquals("ended/error", w.states("c2").last())
        assertFalse(w.events.any { it.startsWith("dial") })
    }

    @Test fun `reports a call that a crash has cut off`() {
        val w = World(unfinished = "old")
        w.bridge.connected()
        assertEquals(listOf("ended/error"), w.states("old"))
    }

    @Test fun `says hello only when something has changed`() {
        w.bridge.sayHello()
        assertEquals(0, w.sent.size)
        state(PhoneState.ACTIVE)
        w.bridge.sayHello()
        w.bridge.sayHello()
        assertEquals(listOf(true), w.sentOf("phone.hello").map { it.getBoolean("busy") })
    }

    @Test fun `names the SIMs, and the last ones if they cannot be read just then`() {
        fun sims() = w.sentOf("phone.hello").last().getJSONArray("sims").let { a -> List(a.length()) { a.getJSONObject(it).getInt("id") } }
        w.fake.cards = listOf(Sim(2, 0, "A"), Sim(5, 1, "B"))
        w.bridge.sayHello()
        assertEquals(listOf(2, 5), sims())
        w.fake.cards = null
        w.bridge.connected()
        assertEquals(listOf(2, 5), sims())
        w.fake.cards = emptyList()
        w.bridge.sayHello()
        assertEquals(emptyList<Int>(), sims())
        assertEquals(3, w.sentOf("phone.hello").size)
    }

    @Test fun `logs no number`() {
        w.start(number = "13900001234")
        w.limits.rtcUp()
        w.run(1_000)
        w.bridge.message("13900001234")
        val text = log.toString()
        assertTrue(text, "*********34" in text)
        assertFalse(text, "0000" in text)
    }
}
