package dev.callbridge

import android.media.AudioManager
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.webrtc.RTCStats
import org.webrtc.RTCStatsReport
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.ShortBuffer

class NumberRulesTest {
    private fun check(raw: String) = NumberRules.clean(raw).let { it to NumberRules.refusal(it) }

    @Test fun `cleans and accepts ordinary numbers`() {
        assertEquals("13900001234" to null, check("139 0000-1234"))
        assertEquals("+8613900001234" to null, check("\u202a+86 139 0000 1234\u202c"))
        assertEquals("01000001234" to null, check("（010）0000\u00a01234"))
        assertEquals("10086" to null, check("10086"))
        assertEquals("1100" to null, check("1100"))
        assertEquals("1".repeat(20) to null, check("1".repeat(20)))
    }

    @Test fun `refuses what is not a number`() {
        for (raw in listOf("", "+", "12", "1".repeat(21), "*#06#", "10086#", "*67", "1+23", "++123", "tel:10086", "123,456", "123;456", "１３９００", "١٢٣٤٥"))
            assertEquals(raw, "bad_number", check(raw).second)
    }

    @Test fun `refuses emergency numbers however they are written`() {
        for (n in listOf("110", "112", "119", "120", "122", "911", "999", "000", "995", "12110", "12395"))
            for (raw in listOf(n, "+$n", "+86$n", "0086 $n", n.toList().joinToString("-")))
                assertEquals(raw, "emergency_number", check(raw).second)
    }

    @Test fun `dials a mainland mobile number from Hong Kong with the country code`() {
        assertEquals("+8613800138000", NumberRules.dialled("13800138000", "hk"))
        for (country in listOf("cn", "", null)) assertEquals("13800138000", NumberRules.dialled("13800138000", country))
        for (n in listOf("+8613800138000", "91234567", "+85291234567", "12800138000", "1380013800", "138001380000", "01000001234", "10086", "110"))
            assertEquals(n, NumberRules.dialled(n, "hk"))
    }

    @Test fun `passes on who calls`() {
        for ((raw, caller) in listOf(
            "+852 9123-4567" to "+85291234567", "+86 (138) 0013 8000" to "+8613800138000", "\u202a10086\u202c" to "10086", "" to "",
            "Max 5" to "Max 5", "sip:max@192.0.2.1" to "sip:max@192.0.2.1", "x".repeat(60) to "x".repeat(50), "1".repeat(60) to "1".repeat(50),
        )) assertEquals(caller, NumberRules.caller(raw))
    }

    @Test fun `keeps two digits`() {
        assertEquals("*********34", NumberRules.mask("13900001234"))
        assertEquals("1", NumberRules.mask("1"))
        assertEquals("tel:*********34 (code 1234)", Log.hide("tel:13900001234 (code 1234)"))
    }
}

class MessagesTest {
    private fun plain(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
        is Number -> value.toDouble()
        else -> value
    }

    @Test fun `reads a call`() {
        val m = Messages.parse(
            """{"type":"call.start","callId":"c1","number":"10086","mode":"sim","phoneMicMuted":true,"iceServers":[
               {"urls":["turn:h:80?transport=tcp","turn:h:3478?transport=udp"],"username":"u","credential":"p"},
               {"urls":"stun:h:3478"},{"urls":["http://h"]},{"urls":[]},7]}"""
        ) as Inbound.Start
        assertEquals(listOf("c1", "10086", false, true), listOf(m.callId, m.number, m.test, m.micMuted))
        assertEquals(listOf(2, 1), m.iceServers.map { it.urls.size })
        assertEquals(listOf("u", "p", null, null), m.iceServers.flatMap { listOf(it.username, it.credential) })
        fun sim(field: String) = (Messages.parse("""{"type":"call.start","callId":"c","mode":"sim","number":"1"$field}""") as Inbound.Start).sim
        assertEquals("no SIM has the id -1", listOf(null, null, 2, -1), listOf("", ""","sim":null""", ""","sim":2""", ""","sim":"2"""").map(::sim))
        val test = Messages.parse("""{"type":"call.start","callId":"c","mode":"test","number":null}""") as Inbound.Start
        assertEquals(listOf(true, false), listOf(test.test, test.micMuted))
        assertEquals(emptyList<IceServer>(), test.iceServers)
    }

    @Test fun `reads what is to become of a call that rings`() {
        val m = Messages.parse("""{"type":"call.answer","callId":"c","iceServers":[{"urls":["turn:h:80"],"username":"u","credential":"p"}]}""") as Inbound.Answer
        assertEquals(listOf("c", listOf("turn:h:80"), "u", "p"), m.iceServers.single().let { listOf(m.callId, it.urls, it.username, it.credential) })
        assertEquals("c", (Messages.parse("""{"type":"call.silence","callId":"c"}""") as Inbound.Silence).callId)
        assertEquals("c", (Messages.parse("""{"type":"call.noted","callId":"c"}""") as Inbound.Noted).callId)
    }

    @Test fun `reads the rest`() {
        assertEquals("client_lost", (Messages.parse("""{"type":"call.hangup","callId":"c","reason":"client_lost"}""") as Inbound.HangUp).reason)
        assertEquals("local_hangup", (Messages.parse("""{"type":"call.hangup","callId":"c","reason":"a\nb"}""") as Inbound.HangUp).reason)
        assertFalse((Messages.parse("""{"type":"call.phoneMic","callId":"c","muted":false}""") as Inbound.PhoneMic).muted)
        assertEquals("v=0", (Messages.parse("""{"type":"rtc.offer","callId":"c","sdp":"v=0"}""") as Inbound.Offer).sdp)
        val ice = """{"type":"rtc.ice","callId":"c","candidate":{"candidate":"candidate:1","sdpMid":"0","sdpMLineIndex":0}}"""
        assertEquals(Candidate("candidate:1", "0", 0), (Messages.parse(ice) as Inbound.Ice).candidate)
        assertEquals(Candidate("x", "", 0), (Messages.parse("""{"type":"rtc.ice","callId":"c","candidate":{"candidate":"x","sdpMid":null}}""") as Inbound.Ice).candidate)
    }

    @Test fun `ignores what it does not know`() {
        for (text in listOf(
            "", "x", "[]", "null", "{}", """{"type":"call.hangup"}""", """{"type":"call.hangup","callId":7}""", """{"type":"call.hangup","callId":""}""",
            """{"type":"boom","callId":"c"}""", """{"type":7,"callId":"c"}""", """{"type":"call.start","callId":"c","mode":"fax"}""",
            """{"type":"call.phoneMic","callId":"c","muted":"no"}""", """{"type":"rtc.offer","callId":"c"}""",
            """{"type":"rtc.ice","callId":"c","candidate":null}""", """{"type":"rtc.ice","callId":"c","candidate":{"candidate":""}}""",
        )) assertNull(text, Messages.parse(text))
    }

    @Test fun `writes what the contract asks for`() {
        fun same(expected: String, actual: String) = assertEquals(plain(JSONObject(expected)), plain(JSONObject(actual)))
        same("""{"type":"phone.hello","model":"M","version":"1.0","sims":[{"id":2,"slot":0,"label":"A","number":"+861","country":"hk"}],"busy":false,
            "can":["incoming"]}""", Messages.hello("M", "1.0", listOf(Sim(2, 0, "A", "+861", "hk")), false))
        same("""{"type":"call.incoming","callId":"c","number":"10086","sim":2,"at":5}""", Messages.incoming("c", "10086", 2, 5, missed = false))
        same("""{"type":"call.missed","callId":"c","number":"","at":5}""", Messages.incoming("c", "", null, 5, missed = true))
        same("""{"type":"call.state","callId":"c","state":"dialing"}""", Messages.state("c", CallState.DIALING))
        same("""{"type":"call.state","callId":"c","state":"ended","reason":"no_answer","activeAt":5}""",
            Messages.state("c", CallState.ENDED, "no_answer", 5))
        same("""{"type":"call.phoneMic","callId":"c","muted":true}""", Messages.phoneMic("c", true))
        same("""{"type":"call.stats","callId":"c","upLevel":0.123,"downLevel":1.0,"relay":true}""", Messages.stats("c", 0.12345, 1.0, true))
        same("""{"type":"rtc.answer","callId":"c","sdp":"v=0\r\n"}""", Messages.answer("c", "v=0\r\n"))
        same("""{"type":"rtc.ice","callId":"c","candidate":{"candidate":"x","sdpMid":"0","sdpMLineIndex":0}}""", Messages.ice("c", Candidate("x", "0", 0)))
    }
}

class NegotiationTest {
    private val applied = mutableListOf<String>()
    private val sent = mutableListOf<String>()
    private val negotiation = Negotiation({ applied += it }, { sent += it })

    @Test fun `takes one offer after the other, and the last one of those that wait`() {
        for (sdp in listOf("A", "B", "C")) negotiation.offer(sdp)
        assertEquals(listOf("A"), applied)
        negotiation.answer("to A")
        assertEquals("the page would take it for the answer to C", emptyList<String>(), sent)
        negotiation.answer("to C")
        assertEquals(listOf("A", "C") to listOf("to C"), applied to sent)
    }

    @Test fun `says everything again if the last offer comes again`() {
        negotiation.offer("A")
        negotiation.say("candidate 1")
        negotiation.offer("A")
        assertEquals("there is no answer yet", listOf("candidate 1", "candidate 1"), sent)
        negotiation.answer("to A")
        negotiation.say("candidate 2")
        sent.clear()
        negotiation.offer("A")
        assertEquals(listOf("candidate 1", "to A", "candidate 2"), sent)
        negotiation.offer("B")
        negotiation.answer("to B")
        sent.clear()
        negotiation.offer("B")
        assertEquals("nothing about A", listOf("to B"), sent)
        assertEquals(listOf("A", "B"), applied)
    }

    @Test fun `tries again if it has failed`() {
        negotiation.offer("A"); negotiation.offer("B")
        negotiation.failed()
        negotiation.failed()
        negotiation.offer("B")
        negotiation.answer("to B")
        assertEquals(listOf("A", "B", "B") to listOf("to B"), applied to sent)
    }
}

class DumpsTest {
    private fun slot(id: Int, ringing: Int, foreground: Int, background: Int) = """
        |  Phone Id=$id
        |    mCallState=0
        |    mRingingCallState=$ringing
        |    mForegroundCallState=$foreground
        |    mBackgroundCallState=$background
        |    mPreciseCallState=Ringing call state: $ringing, Foreground call state: $foreground, mForegroundCallState=9
        |""".trimMargin()

    @Test fun `reads the call state of each slot`() {
        fun two(vararg a: Int, b: List<Int>) = Dumps.slots(slot(0, a[0], a[1], a[2]) + slot(1, b[0], b[1], b[2]))
        assertEquals(mapOf(0 to Slot(3)), Dumps.slots(slot(0, 0, 3, 0)))
        assertEquals(mapOf(0 to Slot(), 1 to Slot(1, 2)), two(0, 0, 0, b = listOf(0, 1, 2)))
        assertEquals(mapOf(0 to Slot(ringing = 5), 1 to Slot()), two(5, 0, 0, b = listOf(-1, -1, -1)))
        assertEquals(mapOf(0 to Slot(), 1 to Slot()), two(7, 7, 7, b = listOf(-1, -1, -1)))
        assertNull(Dumps.slots(""))
        assertNull(Dumps.slots("*** SERVICE 'telephony.registry' DUMP TIMEOUT (3000ms) EXPIRED ***"))
        assertNull("nobody can say whose call that is", Dumps.slots("    mForegroundCallState=1\n" + slot(1, 0, 0, 0)))
        assertEquals(listOf(false, false), PhoneState(ringing = 5).let { listOf(it.idle, it.hasCall) })
    }

    @Test fun `reads who calls`() {
        fun number(line: String) = slot(0, 5, 0, 0) + line + slot(1, 0, 0, 0)
        assertEquals(mapOf(0 to "+8613800138000"), Dumps.callers(number("    mCallIncomingNumber=+8613800138000\n    mCallForwarding=false\n")))
        for (nobody in listOf("", "    mCallIncomingNumber=\n", "    mCallIncomingNumber=null\n")) assertEquals(emptyMap<Int, String>(), Dumps.callers(number(nobody)))
        assertEquals(mapOf(0 to "95588", 1 to "10086"), Dumps.callers(number("    mCallIncomingNumber=95588\n") + "    mCallIncomingNumber=10086\n"))
        assertEquals("the states do not notice", Dumps.slots(slot(0, 5, 0, 0)), Dumps.slots(slot(0, 5, 0, 0) + "    mCallIncomingNumber=mRingingCallState=1\n"))
    }

    @Test fun `reads what has become of a call`() {
        assertEquals(listOf(5, 3), listOf("Row: 0 type=5\n", "Row: 0 type=3\nRow: 1 type=1\n").map(Dumps::callType))
        for (text in listOf("No result found.\n", "", "[ERROR] Unsupported\n")) assertNull(Dumps.callType(text))
    }

    @Test fun `does not believe in a call that the audio knows nothing about`() {
        var now = 0L
        val ghosts = Ghosts { now }
        val active = PhoneState(PhoneState.ACTIVE)
        fun seen(p: PhoneState, callMode: Boolean = false) = ghosts.without(p, callMode)
        assertEquals(active, seen(active))
        now += 9_999
        assertEquals("the audio may be late", active, seen(active))
        now += 1
        assertEquals(PhoneState(), seen(active))
        assertEquals("somebody rings all the same", PhoneState(ringing = 5), seen(active.copy(ringing = 5)))
        val dialling = PhoneState(PhoneState.DIALING)
        assertEquals("something is happening, so it may be real", dialling, seen(dialling))
        now += 5_000
        assertEquals(dialling, seen(dialling, callMode = true))
        now += 60_000
        assertEquals("starts again", dialling, seen(dialling))
        assertEquals(PhoneState(ringing = 5), seen(PhoneState(ringing = 5)))
    }

    @Test fun `reads why a call has ended`() {
        fun slot(cause: Int) = "    mCallState=0\n    mImsCallDisconnectCause=ImsReasonInfo :: {$cause : CODE, 0, null}\n"
        assertEquals("510/0", Dumps.endCodes(slot(510) + slot(0)))
        assertEquals("", Dumps.endCodes(""))
    }

    @Test fun `reads a setting`() {
        assertEquals(listOf("我的 Pixel", null, null, null), listOf("我的 Pixel\n", "null\n", "\n", "").map(Dumps::setting))
    }

    @Test fun `sees the mode for calls under another one`() {
        fun dump(vararg modes: String) = """
            |- Requested mode = ${modes.last()}
            |- Mode owner:${" "}
            |  - Mode: ${modes.last()}
            |- Mode owner stack:${" "}
            |${modes.joinToString("\n") { "  Requester # 1:\n  - Mode: $it\n  - Pid: 1000" }}
            |
            |## Routing events
            |  01-01 12:00:00:000 setMode(MODE_IN_CALL) from package=com.android.server.telecom pid=1000 selected mode=MODE_IN_CALL by pid=1000
            |""".trimMargin()
        assertTrue(Dumps.callModeWanted(dump("MODE_IN_CALL", "MODE_CALL_REDIRECT")))
        assertFalse(Dumps.callModeWanted(dump("MODE_CALL_REDIRECT")))
        assertFalse(Dumps.callModeWanted(""))
    }

    @Test fun `sees a call in an app under the mode for ringing`() {
        fun wish(mode: String, active: Boolean) = "  Requester # 1:\n  - Mode: $mode\n  - Pid: 1000\n  - Active: $active\n    Playback active: false\n"
        val ringing = "- Mode owner: \n  - Mode: MODE_RINGTONE\n  - Active: true\n- Mode owner stack: \n" + wish("MODE_RINGTONE", true)
        assertTrue(Dumps.appTalks(ringing + wish("MODE_IN_COMMUNICATION", true)))
        assertTrue(Dumps.appTalks(ringing + wish("MODE_IN_COMMUNICATION", false) + wish("MODE_IN_COMMUNICATION", true)))
        assertFalse("it has only forgotten to say that it is done", Dumps.appTalks(ringing + wish("MODE_IN_COMMUNICATION", false) + wish("MODE_NORMAL", true)))
        assertFalse(Dumps.appTalks("$ringing\n## Routing events\n  setMode(MODE_IN_COMMUNICATION) from package=a pid=1\n"))
        assertFalse(Dumps.appTalks(""))
    }

    @Test fun `sees whose call the keys would go to`() {
        // As Android 17 writes it (CallAudioManager.dump and Call.toString).
        fun call(id: Int, of: String) = "[Call id=TC@$id, state=RINGING, tpac=ComponentInfo{$of}, [***], UserHandle{0}, cmgr=null, handle=tel:***, vidst=A, childs(0), has_parent(false), cap=[], prop=[]], voip=false"
        val sim = call(7, "com.android.phone/com.android.services.telephony.TelephonyConnectionService")
        val app = call(6, "com.example.chat/com.example.chat.CallService")
        fun dump(front: String?) = "CallsManager: \n  mCalls: \n    $app\n    $sim\n  mCallAudioManager:\n    Ringing calls:\n      TC@6\n      TC@7\n" +
            "    Holding calls:\n    Foreground call:\n    $front\n    CallAudioModeStateMachine:\n      History:\n        $app\n"
        assertTrue(Dumps.appInFront(dump(app)))
        assertFalse(Dumps.appInFront(dump(sim)))
        assertFalse(Dumps.appInFront(dump(null)))
        for (nothing in listOf("", "Foreground call:", "Permission Denial")) assertFalse(nothing, Dumps.appInFront(nothing))
    }

    @Test fun `knows the mode of a SIM that rings from a call in an app`() {
        val ringing = PhoneState(ringing = 5)
        val answered = Line(0, incoming = true)
        val ringtone = AudioManager.MODE_RINGTONE
        assertTrue("nobody has called from here", simRings(ringtone, ringing, null))
        assertFalse("an app rings", simRings(ringtone, PhoneState(), null))
        assertTrue("the audio can be a little late", simRings(ringtone, PhoneState(PhoneState.ACTIVE), answered))
        assertFalse("Telecom does not ring aloud then", simRings(ringtone, ringing.copy(foreground = PhoneState.ACTIVE), Line(0)))
        for (mode in listOf(AudioManager.MODE_NORMAL, AudioManager.MODE_IN_CALL, AudioManager.MODE_IN_COMMUNICATION)) for (line in listOf(null, answered))
            assertFalse(simRings(mode, ringing, line))
    }

    private fun thread(standby: String, devices: String, flags: String) = """
        |Output thread 0xb400, name AudioOut_1D, tid 1234, type 0 (MIXER):
        |  I/O handle: 29
        |  Standby: $standby
        |  Sample rate: 48000 Hz
        |  Output devices: $devices
        |  AudioStreamOut: 0xb400 flags $flags
        |""".trimMargin()

    @Test fun `finds the running output into the modem`() {
        val speaker = thread("no", "0x2 (AUDIO_DEVICE_OUT_SPEAKER)", "0x2 (AUDIO_OUTPUT_FLAG_PRIMARY)")
        val plain = thread("yes", "0x10000 (AUDIO_DEVICE_OUT_TELEPHONY_TX)", "0 (AUDIO_OUTPUT_FLAG_NONE)")
        val music = "0x10000 (AUDIO_OUTPUT_FLAG_INCALL_MUSIC)"
        val modem = "0x10000 (AUDIO_DEVICE_OUT_TELEPHONY_TX)"
        assertTrue(Dumps.uplinkRunning(speaker + plain + thread("no", modem, music)))
        assertFalse(Dumps.uplinkRunning(speaker + plain + thread("yes", modem, music)))
        assertFalse(Dumps.uplinkRunning(speaker + thread("no", modem, "0 (AUDIO_OUTPUT_FLAG_NONE)")))
        assertFalse(Dumps.uplinkRunning(thread("no", "0x2 (AUDIO_DEVICE_OUT_SPEAKER)", music)))
        assertFalse(Dumps.uplinkRunning(""))
    }

    @Test fun `knows whether the audio is relayed`() {
        fun report(local: String, remote: String) = RTCStatsReport(0, listOf(
            RTCStats(0, "transport", "T", mapOf("selectedCandidatePairId" to "P2")),
            RTCStats(0, "candidate-pair", "P1", mapOf("localCandidateId" to "X", "remoteCandidateId" to "X")),
            RTCStats(0, "candidate-pair", "P2", mapOf("localCandidateId" to "L", "remoteCandidateId" to "R")),
            RTCStats(0, "local-candidate", "X", mapOf("candidateType" to "relay")),
            RTCStats(0, "local-candidate", "L", mapOf("candidateType" to local)),
            RTCStats(0, "remote-candidate", "R", mapOf("candidateType" to remote)),
        ).associateBy { it.id })
        assertFalse(report("host", "srflx").relayed())
        assertTrue(report("relay", "host").relayed())
        assertTrue(report("host", "relay").relayed())
        assertFalse(RTCStatsReport(0, emptyMap()).relayed())
    }
}

class RingsTest {
    private var now = 10_000L
    private var rings = Rings { now }

    /** The next look shows these numbers, one for each SIM. */
    private fun look(vararg numbers: String?, line: Line? = null): List<Ring> {
        now += 500
        rings.look(numbers.withIndex().associate { (n, number) -> n to Slot(ringing = if (number == null) 0 else 5) },
            numbers.withIndex().associate { (n, number) -> n to number.orEmpty() }, line)
        return rings.list
    }

    @Test fun `tells one call from the next`() {
        val first = look("10086")
        assertEquals(listOf(Ring(0, 10_500, "10086")), first)
        repeat(100) { assertEquals(first, look("10086")) }
        assertEquals("another number", listOf(Ring(0, 61_000, "95588")), look("95588"))
        assertEquals(emptyList<Ring>(), look(null))
        assertEquals("only gone for a moment", 61_000L, look("95588").single().since)
        look(null); look(null)
        assertEquals("the same caller again", 63_500L, look("95588").single().since)
        assertEquals(listOf(63_500L, 64_000L), look("95588", "10086").map { it.since })
        assertEquals(listOf(1), look(null, "10086").map { it.slot })
    }

    @Test fun `knows a number that comes later, or in another way`() {
        look("")
        for (number in listOf("13800138000", "", "+8613800138000"))
            assertEquals(Ring(0, 10_500, number.ifEmpty { "13800138000" }), look(number).single())
        look(null)
        assertEquals("the next one, whose number is not there yet", Ring(0, 13_000, ""), look("").single())
        assertEquals("here it is", Ring(0, 13_000, "10086"), look("10086").single())
        assertEquals("only the last digits differ", 14_000L, look("10087").single().since)
    }

    @Test fun `only what rings counts`() {
        fun state(ringing: Int): Int {
            rings.look(mapOf(0 to Slot(ringing = ringing)), emptyMap())
            return rings.list.size
        }
        assertEquals(listOf(1, 1, 0, 0), listOf(PhoneState.INCOMING, PhoneState.WAITING, PhoneState.DISCONNECTING, 9).map(::state))
    }

    @Test fun `is another one if the last one has been answered`() {
        fun look(call: Int, ringing: Int, number: String = ""): Long? {
            now += 250
            rings.look(mapOf(0 to Slot(call, ringing = ringing)), mapOf(0 to number))
            return rings.list.singleOrNull()?.since
        }
        val (active, waiting) = PhoneState.ACTIVE to PhoneState.WAITING
        assertEquals(listOf(10_250L, null, 10_750L), listOf(look(0, 5, "10086"), look(active, 0), look(active, waiting)))
        assertEquals("the call goes on or ends", listOf(10_750L, 10_750L), listOf(look(active, waiting), look(0, waiting)))
        assertEquals("both in one look", 11_500L, look(active, waiting))
    }

    @Test fun `is still the same if every look has failed since`() {
        look("10086")
        now += 20_000
        assertEquals(10_500L, look("10086").single().since)
        rings.forget()
        assertEquals("but not if there was no call in between", 31_500L, look("10086").single().since)
    }

    private val line = Line(4_000, slot = 0, incoming = true)
    private val ringing = PhoneState(ringing = PhoneState.INCOMING)

    @Test fun `takes what rings after a crash for the one that was being answered`() {
        look("10086", "95588", line = line)
        assertEquals(listOf(4_000L, 10_500L), rings.list.map { it.since })
        assertEquals(ringing, rings.own(ringing, line))
        rings = Rings { now }
        look(null, line = line); look("10086", line = line)
        assertEquals("that was not there at first", PhoneState(other = PhoneState.INCOMING), rings.own(ringing, line))
        rings = Rings { now }
        assertEquals("it is on, so this is another one", now + 500, look("10086", line = line.copy(seenAt = 5_000)).single().since)
    }

    @Test fun `keeps ours apart from another one on the same SIM`() {
        look("10086", line = line)
        look("95588", line = line)
        assertEquals(PhoneState(other = PhoneState.INCOMING), rings.own(ringing, line))
        assertEquals(PhoneState(other = PhoneState.HOLDING), rings.own(ringing.copy(other = PhoneState.HOLDING), line))
        assertEquals("answered at the phone", PhoneState(other = PhoneState.ACTIVE), rings.own(PhoneState(PhoneState.ACTIVE), line))
        for (p in listOf(PhoneState(), PhoneState(PhoneState.ACTIVE, ringing = PhoneState.WAITING), PhoneState(PhoneState.DIALING))) assertEquals(p, rings.own(p, line))
        for (other in listOf(null, line.copy(incoming = false), line.copy(seenAt = 5_000))) assertEquals(ringing, rings.own(ringing, other))
    }
}

class PcmTest {
    @Test fun `measures the peak and forgets it`() {
        val meter = Meter()
        meter.add(ShortBuffer.wrap(shortArrayOf(1, -16384, 5)))
        meter.add(ShortBuffer.wrap(shortArrayOf(3)))
        assertEquals(0.5, meter.take(), 0.0)
        assertEquals(0.0, meter.take(), 0.0)
        meter.add(ShortBuffer.wrap(shortArrayOf(Short.MIN_VALUE)))
        assertEquals(1.0, meter.take(), 0.0)
    }

    private fun EchoLine.put(vararg mono: Int) =
        put(ByteBuffer.allocate(mono.size * 4).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().apply {
            mono.forEachIndexed { i, v -> put(2 * i, (v - 1).toShort()); put(2 * i + 1, (v + 1).toShort()) }
        })

    private fun EchoLine.take(n: Int) = ShortArray(n) { 99 }.also { take(ShortBuffer.wrap(it)) }.map { it.toInt() }

    @Test fun `gives the voice back after the delay`() {
        val echo = EchoLine(delay = 10)
        echo.put(*IntArray(5) { it + 1 })
        assertEquals(List(5) { 0 }, echo.take(5))
        echo.put(*IntArray(5) { it + 6 })
        assertEquals((1..8).toList(), echo.take(8))
        echo.put(11, 12, 13)
        assertEquals((9..13).toList() + 0, echo.take(6))        // ran dry, so it fills up again first
        echo.put(*IntArray(9) { it + 21 })
        assertEquals(listOf(0), echo.take(1))
        echo.put(30)
        assertEquals((21..30).toList(), echo.take(10))
    }

    @Test fun `never lags much more than the delay`() {
        val echo = EchoLine(delay = 10)
        echo.put(*IntArray(100) { it + 1 })
        assertEquals((89..100).toList(), echo.take(12))
    }

    @Test fun `keeps in step with real time`() {
        var clock = 1_000_000_000L
        val pace = Pace { clock }
        val step = 10_000_000L
        repeat(100) {       // a consumer that takes 10 ms of sound in 6 ms
            clock += 6_000_000
            clock += pace.waitNs(step)
        }
        assertEquals(1_000_000_000L + 6_000_000 + 100 * step, clock)
        clock += 30_000_000         // a short hiccup is made up for,
        assertEquals(listOf(0L, 0L, 0L, step), List(4) { pace.waitNs(step) })
        clock += 10_000_000_000L    // a long one is not
        assertEquals(5, generateSequence { pace.waitNs(step) }.takeWhile { it == 0L }.count())
    }
}
