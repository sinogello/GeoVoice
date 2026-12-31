package dev.callbridge

import org.json.JSONObject
import java.io.File

/** A phone whose state the test sets. A hang-up works at once unless the test says otherwise, and so does answering. */
class FakePhone(private val events: MutableList<String>, clock: () -> Long = { 1 }) : Phone {
    var now: PhoneState? = PhoneState()
    /** Of whoever rings. */
    var number = "13800138000"
    var onAnswer = { now = PhoneState(PhoneState.ACTIVE) }
    var onCallKey = {}
    var callKeyWorks = true
    var fate: String? = null
    var dialled = Dial.SENT
    var keyWorks = true
    var onPress = { now = PhoneState() }
    var ended: Boolean? = false
    var cards: List<Sim>? = listOf(Sim(2, 0, "A"))
    var stale = emptyMap<Int, Slot>()
    var dialledFrom: String? = null

    private val rings = Rings(clock)
    /** The line that each look was for. */
    val looks = mutableListOf<Line?>()

    // Somebody who rings on the other SIM has [PhoneState.other].
    override fun state(line: Line?): PhoneState? {
        looks += line
        val p = now ?: return null
        rings.look(mapOf(0 to Slot(ringing = p.ringing), 1 to Slot(ringing = if (p.other == PhoneState.INCOMING) p.other else 0)), mapOf(0 to number), line)
        return rings.own(p, line)
    }

    override fun rings() = rings.list
    override fun nobodyRings() = rings.forget()
    override fun answer() { events += "answer"; onAnswer() }
    override fun pressCall(): Boolean { events += "call key"; if (callKeyWorks) onCallKey(); return callKeyWorks }
    override fun silence() { events += "ringer off" }
    override fun fate(line: Line) = fate
    override fun stale(slot: Int) = stale
    override fun sims() = cards
    override fun dial(number: String, sim: Sim?): Dial { events += "dial $number"; dialledFrom = sim?.id?.toString() ?: "no choice"; return dialled }
    override fun pressEnd(): Boolean { events += "press"; if (keyWorks) onPress(); return keyWorks }
    override fun hasEnded(line: Line) = ended
    override fun endCodes() = "510"
}

/** The real one crashes in native code when it is used after [close], except for the phone's own sound. */
class FakeMedia(private val events: MutableList<String>, private val send: (String) -> Unit) : Media {
    var problem: String? = null
    var muted = false
    var closed = true
    private lateinit var negotiation: Negotiation
    /** The phone itself makes no sound. A test can undo it, as the phone does. */
    var silent = false
    var restores = 0
    var open = false
    var onAnswered = {}
    var onClose = {}

    /** The next call has a new one. */
    fun begin(callId: String, muted: Boolean) {
        check(closed) { "two at once" }
        closed = false
        restores = 0
        this.muted = muted
        negotiation = Negotiation({ sdp ->
            events += "offer $sdp"
            negotiation.say(Messages.ice(callId, Candidate("ours for $sdp", "0", 0)))
            negotiation.answer(Messages.answer(callId, "answer to $sdp"))
        }, send)
    }

    private fun use(event: String? = null) {
        check(!closed) { "used after close: $event" }
        if (event != null) events += event
    }

    override fun offer(sdp: String) { use(); negotiation.offer(sdp) }
    override fun candidate(c: Candidate) = use("candidate ${c.sdp}")
    override fun silence() { if (!silent) events += "silence"; silent = true }
    override fun openAudio() { use("audio"); open = true }
    override fun answered() { use("answered"); onAnswered() }
    override fun check(): String? { use(); return problem }
    override fun muteMic(muted: Boolean) { use("mute $muted"); this.muted = muted }
    override fun micMuted() = muted
    override fun stats(): String { use(); return Messages.stats("c1", 0.5, 0.25, false) }
    override fun close() { use("close"); closed = true; open = false; onClose() }
    override fun restore() { events += "restore"; restores++; silent = false }
}

class FakeGuard(private val events: MutableList<String>) : GuardLink {
    override var ready = true
    var works = true
    override fun tell(note: String): Boolean { events += "guard $note"; return works }
}

/** Takes every note and keeps none. */
val NO_JOURNAL = Journal(File("/does/not/exist"), "boot")

/** A bridge with everything around it faked, and a clock that only moves when the test says so. */
class World(unfinished: String? = null, phoneOf: (World) -> Phone = { it.fake }) {
    var time = 1_000_000L
    val events = mutableListOf<String>()
    val sent = mutableListOf<JSONObject>()
    val fake = FakePhone(events) { time }
    val phone = phoneOf(this)
    val media = FakeMedia(events) { send(it) }
    val guard = FakeGuard(events)
    val limits = Limits { time }
    var online = true
    var inCallMode = true
    var inCall = { fake.now?.idle != true }
    var ticking = false
    var remembered: String? = null
    var servers = emptyList<IceServer>()

    private fun send(text: String): Boolean {
        if (online) sent += JSONObject(text)
        return online
    }

    private val host = object : Host {
        override fun inCallMode() = this@World.inCallMode
        override fun inCall() = this@World.inCall()
        override fun hello(sims: List<Sim>, busy: Boolean) = Messages.hello("M", "1.0", sims, busy)
        override fun guard() = this@World.guard
        override fun media(callId: String, test: Boolean, micMuted: Boolean, servers: List<IceServer>, guard: GuardLink) =
            this@World.media.also { it.begin(callId, micMuted); this@World.servers = servers }
        override fun ticking(on: Boolean) { this@World.ticking = on }
        override fun remember(callId: String?) { remembered = callId }
    }

    val bridge = Bridge(host, phone, limits, ::send, { time }, unfinished)

    init {
        limits.socketUp()
        bridge.connected()
        sent.clear()
    }

    fun receive(type: String, vararg fields: Pair<String, Any?>) =
        bridge.message(JSONObject().put("type", type).apply { for ((k, v) in fields) put(k, v) }.toString())

    fun start(mode: String = "sim", number: String = "10086", id: String = "c1", sim: Int? = null) =
        receive("call.start", "callId" to id, "number" to number, "mode" to mode, "sim" to sim)

    fun hangUp(id: String = "c1", reason: String = "local_hangup") = receive("call.hangup", "callId" to id, "reason" to reason)

    fun run(ms: Long) = repeat((ms / TICK_MS).toInt()) {
        time += TICK_MS
        live()
    }

    /** What the daemon does all by itself. */
    fun live() {
        if (ticking) bridge.tick() else if (time % (2 * TICK_MS) == 0L) bridge.watch()
    }

    /** A call that has been answered and has its audio open. */
    fun talk() {
        start()
        limits.rtcUp()
        run(250)
        fake.now = PhoneState(PhoneState.ACTIVE)
        run(2_000)
    }

    /** The states told to the server, like `dialing` or `ended/no_answer`. */
    fun states(id: String = "c1") = sent.filter { it.getString("type") == "call.state" && it.getString("callId") == id }
        .map { it.getString("state") + (it.opt("reason")?.let { r -> "/$r" } ?: "") }

    fun sentOf(type: String) = sent.filter { it.getString("type") == type }

    companion object { const val TICK_MS = 250L }
}
