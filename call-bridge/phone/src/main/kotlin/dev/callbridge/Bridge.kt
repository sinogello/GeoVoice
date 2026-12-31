package dev.callbridge

import java.security.SecureRandom

/** WebRTC and the audio of one call. */
interface Media {
    fun offer(sdp: String)
    fun candidate(c: Candidate)
    /**
     * Makes sure that the phone itself makes no sound, and that nobody hears the room if the owner does not want that. Before
     * dialling or answering, and then with every tick until [restore]: it comes undone.
     */
    fun silence()
    fun openAudio()
    /** The called party has answered. Comes before [openAudio] if they were quick. */
    fun answered()
    /** Looks after the open audio, on every tick. Returns what is wrong if one direction does not work. */
    fun check(): String?
    fun muteMic(muted: Boolean)
    /** What the phone really does, not what was asked for. */
    fun micMuted(): Boolean
    /** The `call.stats` message. */
    fun stats(): String
    fun close()
    /** Puts the phone's sound, microphone and audio mode back. Not while our call may still be on: it opens the microphone. */
    fun restore()
}

/** The second process that ends the call if this one dies, see [Guard]. */
interface GuardLink {
    val ready: Boolean
    fun tell(note: String): Boolean
}

/** What the bridge needs from the phone besides telephony. */
interface Host {
    fun inCallMode(): Boolean
    /** Is there any call on the phone, even one that only rings? To ask this costs next to nothing. */
    fun inCall(): Boolean
    fun hello(sims: List<Sim>, busy: Boolean): String
    fun guard(): GuardLink
    fun media(callId: String, test: Boolean, micMuted: Boolean, servers: List<IceServer>, guard: GuardLink): Media
    /** Start or stop calling [Bridge.tick] four times a second. */
    fun ticking(on: Boolean)
    /** Keeps the id of the running call on disk, so that a restarted daemon can report its end. */
    fun remember(callId: String?)
}

/** Runs one call at a time. Everything in here happens on the one executor. */
class Bridge(
    private val host: Host,
    private val phone: Phone,
    private val limits: Limits,
    private val send: (String) -> Boolean,
    private val now: () -> Long,
    unfinished: String? = null,
) {
    private class Call(
        val id: String, val test: Boolean, val number: String, val sim: Int?, val guard: GuardLink, val media: Media, val startedAt: Long,
        val machine: CallMachine, val offer: Offer?,
    ) {
        var told: CallState? = null
        var lineTold: Line? = null
        var activeAt: Long? = null
        var readAt: Long? = null
        var inCallAt: Long? = null
        var audio = false
        var micTold: Boolean? = null
        var statsAt = 0L
        var closed = false
        var restored = false
        var callKey = false
        val name = "通话 ${id.take(8)}"
    }

    /** Somebody calls, and the owner may take it. [line]: what it is once it has been answered. [at]: when it began to ring, as wall time. */
    private class Offer(val id: String, var line: Line, val at: Long, var number: String) {
        /** The number as the server has it, null if it has not heard of this call. */
        var told: String? = null
        var goneAt: Long? = null
        var declined = false
        var pressedAt: Long? = null
        val name = "来电 ${id.take(8)}"
    }

    private var call: Call? = null
    /** Until it is over, or on: while it is being answered, [call] is there too. */
    @Volatile private var offer: Offer? = null
    /** The owner does not want this one. It can go on ringing. */
    private var declined: Line? = null
    private val random = SecureRandom()
    private var sims = emptyList<Sim>()
    private var hello: String? = null
    /** The last `ended`. Repeated after every reconnect: the server ignores it unless it still waits for it. */
    private var farewell = unfinished?.let { Messages.state(it, CallState.ENDED, "error") }
    /** The calls that nobody has taken, by their ids: what the server is told of them. Repeated in the same way, until it knows. */
    private val missed = LinkedHashMap<String, String>()

    /** From any thread. */
    val offering get() = offer != null

    /** Nothing is on, neither ours nor somebody else's. */
    val idle get() = call == null && offer == null && !host.inCall()

    fun connected() {
        hello = null
        sayHello()
        missed.values.forEach { send(it) }
        val c = call
        if (c == null || c.told == CallState.ENDED) {
            farewell?.let(send)
        } else {
            c.told = null
            c.micTold = null
            report(c)
        }
        offer?.let(::tell)
    }

    fun sayHello() {
        phone.sims()?.let { sims = it }
        val text = host.hello(sims, busy = inUse())
        if (text != hello && send(text)) hello = text
    }

    /** By somebody else. A call that is being offered does not count. */
    private fun inUse(): Boolean {
        if (call?.machine?.handsOff == false) return false
        val o = offer ?: return phone.state()?.idle == false
        return phone.state(o.line)?.copy(ringing = 0)?.idle == false
    }

    fun message(text: String) {
        val m = Messages.parse(text) ?: return Log.line("忽略了一条无法识别的消息")
        if (m is Inbound.Start) return start(m)
        if (m is Inbound.Noted) missed.remove(m.callId)
        offer?.takeIf { it.id == m.callId }?.let { o ->
            when {
                m is Inbound.Answer -> return answer(o, m.iceServers)
                m is Inbound.Silence -> return phone.silence()
                // Only the owner can decline it. If something has gone wrong on the server's side, it rings on and is offered again.
                m is Inbound.HangUp && call?.machine?.line == null -> return if (m.reason in BY_OWNER) decline(o) else over(o, m.reason)
            }
        }
        val c = call?.takeIf { it.id == m.callId && !it.machine.ending } ?: return
        when (m) {
            is Inbound.HangUp -> end(c, m.reason)
            is Inbound.PhoneMic -> {
                c.media.muteMic(m.muted)
                c.micTold = null
            }
            is Inbound.Offer -> c.media.offer(m.sdp)
            is Inbound.Ice -> c.media.candidate(m.candidate)
            is Inbound.Start, is Inbound.Answer, is Inbound.Silence, is Inbound.Noted -> Unit
        }
    }

    /** Twice a second as long as no call of ours is on: does somebody call, or have they stopped? */
    fun watch() {
        offer?.let {
            look(it)
            return
        }
        if (!host.inCall()) return phone.nobodyRings()
        val p = phone.state() ?: return
        val ring = phone.rings().singleOrNull() ?: return
        if (!p.onlyRings || declined.let { it?.slot == ring.slot && it.dialedAt == ring.since }) return
        if (ring.number.isEmpty() && now() - ring.since < NUMBER_MS) return         // it can come a moment later
        // What telephony has lost on its own SIM can look just like this one will once it is on.
        val line = Line(ring.since, slot = ring.slot, stale = phone.stale(ring.slot) - ring.slot, incoming = true)
        val id = ByteArray(16).also(random::nextBytes).joinToString("") { "%02x".format(it) }
        val o = Offer(id, line, System.currentTimeMillis() - (now() - ring.since), NumberRules.caller(ring.number))
        offer = o
        Log.line("${o.name} 响铃，" + if (o.number.isEmpty()) "没有号码" else "号码 ${NumberRules.mask(o.number)}")
        sayHello()      // the last one may have called the phone busy
        tell(o)
    }

    private fun tell(o: Offer) {
        if (send(about(o, missed = false))) o.told = o.number
    }

    private fun about(o: Offer, missed: Boolean) = Messages.incoming(o.id, o.number, sims.find { it.slot == o.line.slot }?.id, o.at, missed)

    /** Also about one that the server has never heard of. Before its `ended`: then the notification changes and does not vanish first. */
    private fun note(o: Offer) {
        val text = about(o, missed = true)
        if (missed.size == KEPT) missed.remove(missed.keys.first())
        missed[o.id] = text
        send(text)
    }

    /** Does it still ring? Returns what the look has shown, null if it has failed. */
    private fun look(o: Offer): PhoneState? {
        val p = phone.state(o.line) ?: return null
        o.line = o.line.copy(stale = p.stale)
        if (p.rings || p.ringing == PhoneState.DISCONNECTING) {
            o.goneAt = null
            phone.rings().find { it.slot == o.line.slot }?.let { o.number = NumberRules.caller(it.number) }
            if (o.number != o.told) tell(o)
            if (o.declined && p.rings) press(o, alone = p.onlyRings)
        } else if (p.answered) {
            over(o, "taken")
        } else {
            val gone = now() - (o.goneAt ?: now().also { o.goneAt = it })
            if (gone < GONE_MS) return p        // one look can be wrong
            val fate = if (o.declined) "rejected" else phone.fate(o.line)
            if (fate != null || gone >= GONE_MS + LOG_MS) over(o, fate ?: "missed")
        }
        return p
    }

    /** The end-call key declines a call that rings, but if there is another one, it would hit that. */
    private fun press(o: Offer, alone: Boolean) {
        if (!alone) return over(o, "rejected")
        if (o.pressedAt.let { it != null && now() - it < PRESS_AGAIN_MS }) return
        o.pressedAt = now()
        if (!phone.pressEnd()) o.pressedAt = null
    }

    private fun over(o: Offer, reason: String) {
        call?.let { return end(it, reason) }        // it was about to be answered
        offer = null
        Log.line("${o.name} 结束，原因 $reason")
        if (reason == "missed") note(o)
        if (o.told != null) farewell = Messages.state(o.id, CallState.ENDED, reason).also { send(it) }
        sayHello()
    }

    /** If it was about to be answered, all that is put away without a word: the server hears of the end when it does not ring any more. */
    private fun decline(o: Offer) {
        o.declined = true
        declined = o.line
        look(o)
        call?.let {
            it.told = CallState.ENDED
            end(it, "rejected")
        }
    }

    private fun answer(o: Offer, servers: List<IceServer>) {
        if (call != null || o.declined) return      // the server says it again when the phone has come back
        Log.line("${o.name} 接听")
        open(o.id, servers, micMuted = true, offer = o)
    }

    fun tick() {
        limits.beats++
        val c = call ?: return
        limits.breach()?.let { end(c, it) }
        if (c.machine.state == CallState.CONNECTING && !c.machine.ending) {
            if (c.offer != null) accept(c, c.offer) else if (limits.connected) begin(c)
        }
        keepSilent()
        read(c)
        if (!c.callKey && c.machine.wantsCallKey) c.callKey = phone.pressCall()
        if (!c.machine.ending && c.machine.state != CallState.CONNECTING) sound(c)
        follow(c)
    }

    /** With every tick, and right after a change of the audio mode, because Android sets the volumes again then. */
    fun keepSilent() {
        val c = call?.takeIf { it.machine.state != CallState.CONNECTING && !it.restored } ?: return
        c.media.silence()
        // One that has come in gets the audio with the answer, and that can be a while before it is on.
        if (c.offer != null) c.inCallAt = if (host.inCallMode()) c.inCallAt ?: now() else null
    }

    private fun start(m: Inbound.Start) {
        if (m.callId == call?.id) return
        val number = NumberRules.clean(m.number)
        val refusal = when {
            call != null || offer != null -> "phone_busy"
            m.test -> lineRefusal()
            else -> NumberRules.refusal(number) ?: lineRefusal()
        }
        if (refusal != null) {
            Log.line("拒绝了一次呼叫：$refusal")
            farewell = Messages.state(m.callId, CallState.ENDED, refusal).also { send(it) }
            return
        }
        val c = open(m.callId, m.iceServers, m.micMuted, m.test, number, m.sim)
        Log.line("${c.name} 开始，" + if (m.test) "测试模式" else "号码 ${NumberRules.mask(number)}")
        report(c)
    }

    private fun open(
        id: String, servers: List<IceServer>, micMuted: Boolean, test: Boolean = false, number: String = "", sim: Int? = null, offer: Offer? = null,
    ): Call {
        limits.begin()
        host.remember(id)
        val guard = host.guard()
        val media = host.media(id, test, micMuted, servers, guard)
        val c = Call(id, test, number, sim, guard, media, now(), CallMachine(test, hasEnded = phone::hasEnded), offer)
        call = c
        host.ticking(true)
        return c
    }

    /** Rule 4: only an idle phone may be used. Not knowing is not good enough. */
    private fun lineRefusal(): String? {
        val state = phone.state() ?: return "error"
        return if (state.idle) null else "phone_busy"
    }

    /** WebRTC is connected: now, and not earlier, the call may go out. */
    private fun begin(c: Call) {
        if (!c.guard.ready) {
            if (now() - c.startedAt >= GUARD_MS) end(c, "error")
            return
        }
        // Looked up right before dialling, see [Phone.dial]. If they cannot be read, the last ones will do as long as there is only
        // one: Android finds that by itself, and its country decides what is dialled.
        val seen = if (c.test) emptyList() else phone.sims()
        val all = seen ?: sims.takeIf { it.size == 1 } ?: return end(c, "error")
        val sim = if (c.sim == null) all.singleOrNull() else all.find { it.id == c.sim }
        if (sim == null && (c.sim != null || all.size > 1)) return end(c, "no_sim")
        val number = NumberRules.dialled(c.number, sim?.country)
        if (!c.test) NumberRules.refusal(number)?.let { return end(c, it) }
        lineRefusal()?.let { return end(c, it) }
        c.media.silence()
        if (c.test) return c.machine.startTest()
        val line = Line(now(), slot = sim?.slot, stale = sim?.let { phone.stale(it.slot) }.orEmpty())
        if (!c.guard.tell(Leftover.dial(line))) return end(c, "error")
        if (sim != null) Log.line("${c.name} 用卡 ${sim.slot + 1} 拨号")
        c.machine.dialed(line)
        c.lineTold = c.machine.line
        limits.line = c.machine.line
        report(c)
        when (phone.dial(number, sim.takeIf { seen != null })) {
            Dial.SENT -> Unit
            Dial.REFUSED -> c.machine.refused(now())
            Dial.UNCLEAR -> {
                c.machine.stuck()
                end(c, "error")
            }
        }
    }

    /** With every tick until the call may be answered: not before the guard is there and WebRTC is connected. */
    private fun accept(c: Call, o: Offer) {
        val p = look(o)
        if (!limits.connected) return
        if (p == null || !c.guard.ready) {
            if (now() - c.startedAt >= GUARD_MS) end(c, "error")
            return
        }
        if (!p.rings) return        // on its way out, or gone: this look has told why, or the next ones do
        if (!p.onlyRings) return end(c, "phone_busy")
        if (!c.guard.tell(Leftover.answer(o.line))) return end(c, "error")
        c.machine.accepted(o.line, now())
        c.lineTold = o.line
        limits.line = o.line
        c.media.silence()
        phone.answer()
    }

    private fun read(c: Call) {
        val m = c.machine
        if (!m.watching) return
        val pause = if (m.urgent) 0 else if (m.state == CallState.ACTIVE) 1_000 else 500
        c.readAt?.let { if (now() - it < pause) return }
        c.readAt = now()
        val press = m.read(phone.state(m.line), now())
        m.line?.let { if (it != c.lineTold) c.guard.tell(Leftover.note(it)) }
        c.lineTold = m.line
        limits.line = m.line.takeUnless { m.over }
        if (press && !phone.pressEnd()) m.missed()
    }

    private fun sound(c: Call) {
        if (!c.audio) {
            if (!c.test) {
                if (c.machine.line?.seen != true || !host.inCallMode()) return
                val since = c.inCallAt ?: now().also { c.inCallAt = it }
                if (now() - since < SETTLE_MS) return
            }
            c.media.openAudio()
            c.audio = true
        }
        val problem = c.media.check()
        if (problem != null) {
            Log.line("${c.name} $problem")
            if (c.test) return end(c, "error")
        }
        val muted = c.media.micMuted()
        if (muted != c.micTold) {
            c.micTold = muted
            send(Messages.phoneMic(c.id, muted))
        }
        if (now() - c.statsAt >= STATS_MS) {
            c.statsAt = now()
            send(c.media.stats())
        }
    }

    private fun end(c: Call, reason: String) {
        if (c.machine.ending) return
        c.machine.end(reason, now())
        read(c)     // hangs up before anything that may take time
        follow(c)
    }

    /** After everything that may have moved the call on. */
    private fun follow(c: Call) {
        if (call !== c) return
        val m = c.machine
        report(c)       // before the audio is closed: that can take more than a second once the other side has hung up
        if (m.ending && !c.closed) {
            c.closed = true
            limits.ending = true
            Log.line("${c.name} 正在结束，原因 ${m.reason}")
            c.media.close()
        }
        if (m.over) c.guard.tell("over")
        if (!c.restored && (m.over || m.handsOff)) {
            c.restored = true
            c.media.restore()
        } else if (!m.over) {
            return
        }
        if (m.over) {
            c.guard.tell("done")
            if (!c.test) Log.line("${c.name} 结束，系统给的挂断代码：${phone.endCodes().ifEmpty { "没有" }}")
            call = null
            host.ticking(false)
            host.remember(null)
            limits.finish()
        }
        sayHello()
    }

    private fun report(c: Call) {
        val state = c.machine.visible(now())
        if (state == c.told || c.told == CallState.ENDED) return
        if (c.offer != null) {
            if (state < CallState.ACTIVE) return        // for the server it still rings
            offer = null
            if (state == CallState.ENDED && c.machine.reason == "missed") note(c.offer)
        }
        c.told = state
        val answered = state == CallState.ACTIVE && c.activeAt == null
        if (answered) c.activeAt = System.currentTimeMillis()
        Log.line("${c.name} ${state.wire}")
        val ended = state == CallState.ENDED
        val text = Messages.state(c.id, state, c.machine.reason.takeIf { ended }, c.activeAt)
        if (ended) farewell = text
        send(text)
        if (answered) c.media.answered()        // last, because it can take more than a second
    }

    private companion object {
        val BY_OWNER = setOf("rejected", "local_hangup")
        const val GUARD_MS = 10_000L
        const val NUMBER_MS = 1_000L
        const val GONE_MS = 500L
        const val LOG_MS = 1_000L           // so long the call log may take to know why
        const val PRESS_AGAIN_MS = 1_500L
        const val STATS_MS = 1_000L
        const val KEPT = 100
        // The audio framework silences every media player 100 ms after a call has taken the audio focus. Ours must start later.
        const val SETTLE_MS = 600L
    }
}
