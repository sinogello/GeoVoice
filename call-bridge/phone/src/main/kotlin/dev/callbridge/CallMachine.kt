package dev.callbridge

enum class CallState(val wire: String) {
    CONNECTING("connecting"), DIALING("dialing"), RINGING("ringing"), ACTIVE("active"), ENDED("ended")
}

/**
 * A SIM call that was dialled here and is not known to be over. [seenAt]: telephony has first reported it then.
 * [taken]: somebody at the phone has a second SIM call. The end-call key would hit that one, so hands off.
 * [doubt]: a stranger was ringing at the last look, and ours may have gone since. A single active call would be theirs.
 * [stuck]: the dial command did not come back, so the call can still go out much later.
 * [backBy]: the second call is going or gone. If ours comes off hold by then, Telecom did it, later it was somebody at the phone.
 * [IS_BACK] if it has come back in time.
 * [slot]: the SIM it is on, null if nobody knows. [beside]: the second call is on the other SIM.
 * [stale]: what each SIM showed when ours was dialled, although nobody had a call, see [Ghosts]. As long as it shows just that, it is none.
 * [incoming]: it was not dialled but has come in, began to ring at [dialedAt], and Android has been asked to answer it for the owner.
 * It is [seen] once it is on.
 */
data class Line(
    val dialedAt: Long, val seenAt: Long? = null, val taken: Boolean = false, val doubt: Boolean = false, val stuck: Boolean = false,
    val backBy: Long? = null, val slot: Int? = null, val beside: Boolean = false, val stale: Map<Int, Slot> = emptyMap(),
    val incoming: Boolean = false,
) {
    val seen get() = seenAt != null
    /** It has come in, and is not on yet. */
    val rings get() = incoming && !seen
    /**
     * A call that was made earlier or later than this is another one. For one that has come in, the call log has the time when Telecom
     * has heard of it. That can be 5 s before it lets it ring.
     */
    val madeFrom get() = dialedAt - if (incoming) 5_000 else 2_000
    val madeBy get() = if (incoming) dialedAt + 2_000 else seenAt ?: (dialedAt + APPEAR_MS)
    fun seen(now: Long) = if (seen) this else copy(seenAt = now)

    companion object {
        const val APPEAR_MS = 15_000L       // a dialled call has to show up within this
        const val LATE_MS = 30_000L         // and is still caught and hung up within this
        const val IS_BACK = 0L
    }
}

/**
 * The life of one call. It knows nothing about Android or the network: it is told the time and what telephony
 * reports, and decides which call is ours, when it is over and when to press the end-call key.
 * [hasEnded] is [Phone.hasEnded], for the one case in which that decides more than what telephony shows.
 */
class CallMachine(private val test: Boolean = false, line: Line? = null, private val hasEnded: (Line) -> Boolean? = { false }) {
    var state = CallState.CONNECTING
        private set
    var reason: String? = null
        private set
    /** Nothing of this call is left on the phone. */
    var over = false
        private set
    var line = line
        private set
    /** Android was asked to answer, and a look has just shown that nothing has come of it. The call key does the same in another way. */
    var wantsCallKey = false
        private set

    private var endedAt = 0L
    private var aloneAt: Long? = null       // ours may have gone for somebody else's call, up to this look,
    private var notEnded = false            // but the call log has said since that it has not,
    private var unanswered = 0              // or could not be read so many times
    private var dialling = false            // the last look at two calls showed theirs still being dialled
    private var pressedAt: Long? = null
    private var presses = 0
    private var readAt: Long? = null
    private var idleSince: Long? = null
    private var rang = false        // it has rung,
    private var active = line?.let { it.incoming && it.seen && !it.doubt } == true      // it has been answered,
    private var closing = false     // somebody has begun to hang it up
    private var inFront = true     // the last look did not show it on hold
    private var appCall = false     // somebody at the phone talks in another app
    private var other = 0           // what the last look showed on the other SIM, see [PhoneState.other],
    private var elsewhere = false   // and that was a call, while ours was not to be seen
    private var askedAt = 0L        // when Android was asked to answer ours
    private var onlyRings = line?.rings == true     // the last look showed ours ringing, and nothing else: the keys hit that one
    /** Somebody else was ringing at the last look, and may have been answered since. */
    private var stranger = line?.doubt == true
    /** Our call is on, and nobody has begun to hang it up. */
    private val certain get() = active && idleSince == null && pressedAt == null && !closing

    val ending get() = reason != null

    /** Telephony has to be read regularly, */
    val watching get() = !over && (line != null || test && state == CallState.ACTIVE)
    /** and as often as possible while it is about to show whose call is whose. */
    val urgent get() = ending || stranger || closing || idleSince != null || other != 0 || line?.rings == true
    /** Somebody at the phone has another call. They need the phone's audio, and the end-call key would hit them. */
    val handsOff get() = line?.taken == true || appCall || elsewhere

    fun startTest() { state = CallState.ACTIVE }

    fun dialed(line: Line) {
        state = CallState.DIALING
        this.line = line
    }

    /** It rings here, as a look has just shown, and Android is about to be asked to answer it. From now on it is ours. */
    fun accepted(line: Line, now: Long) {
        state = CallState.RINGING
        this.line = line
        askedAt = now
        readAt = now
        onlyRings = true
    }

    /** The dial command was turned down: nothing can come of it. */
    fun refused(now: Long) {
        line = null
        end("error", now)
    }

    /** The dial command hangs. The call can still go out when the phone comes to. */
    fun stuck() { line = line?.copy(stuck = true) }

    fun end(why: String, now: Long) {
        if (ending) return
        reason = why
        endedAt = now
        if (line == null) over = true
    }

    /** The end-call key did not get through. */
    fun missed() { pressedAt = null }

    /** Takes one reading, null if it failed. True: press the end-call key now. */
    fun read(p: PhoneState?, now: Long): Boolean {
        val press = look(p, now)
        line = line?.let { it.copy(doubt = stranger && !certain, stale = p?.stale ?: it.stale) }
        wantsCallKey = p?.onlyRings == true && line?.rings == true && !ending && !notEnded && now - askedAt >= ACCEPT_MS
        return press
    }

    private fun look(p: PhoneState?, now: Long): Boolean {
        if (test) {
            if (p != null && !p.idle) end("phone_busy", now)
            return false
        }
        var line = line ?: return false
        val lateMs = if (line.stuck) STUCK_MS else Line.LATE_MS
        if (line.rings && !ending && now - askedAt >= ANSWER_MS) end("error", now)
        if (p == null) {
            if (now - (readAt ?: line.dialedAt) >= BLIND_MS) end("error", now)
            // Pressing blind is safe if the last look showed our call and nobody else's. If there was none, it is a last resort.
            // With ours on hold the key would reject whoever has begun to ring since.
            val alone = (if (line.rings) onlyRings else line.seen && inFront) && !handsOff && !stranger && idleSince == null && other == 0
            return ending && alone && (readAt != null || now - endedAt >= BLIND_MS) && mayPress(now, PRESS_SLOWLY_MS)
        }
        val blinked = readAt.let { it == null || now - it >= BLINK_MS }
        val lastLook = readAt ?: now
        val crowded = appCall || other != 0
        readAt = now
        inFront = p.foreground != 0
        other = p.other
        elsewhere = p.otherCall && !p.hasCall
        if (line.rings) {
            onlyRings = p.onlyRings
            // If nobody has looked for a while, ours can have gone, and this be the next one.
            if (blinked && !notEnded) {
                if (hasEnded(line) == true) return leave("missed", now)
                notEnded = true         // to ask takes a second, so the next look decides
                return false
            }
            notEnded = false
            if (!p.answered) return stillRings(p, now)
            // As long as there was another call, no key could be pressed. Android would have answered by now if it had meant to, so
            // it was somebody at the phone, and they look after this one as well.
            if (crowded && ending && pressedAt == null && now - endedAt >= ANSWER_MS) return leave("phone_busy", now)
            line = line.seen(now).also { this.line = it }
        }

        // Only a call made on this phone dials or alerts. But if a stranger was ringing and now one call is active, it can be
        // theirs: to answer them ends a call that is still being dialled, and somebody may have wanted ours to end.
        val outgoing = p.foreground == PhoneState.DIALING || p.foreground == PhoneState.ALERTING
        val theirs = stranger && if (line.seen) p.foreground == PhoneState.ACTIVE && p.ringing == 0 && !certain else !outgoing
        // Ours does not dial again once it has got this far. Somebody has made a call of their own right after it.
        val gone = idleSince != null && (rang || pressedAt != null)
        val another = if (line.incoming) outgoing else p.foreground == PhoneState.DIALING && (active || closing || gone)
        if (stranger && p.ringing == 0) mayHaveGone(now)
        stranger = p.ringing != 0 || stranger && p.foreground == PhoneState.DISCONNECTING
        appCall = p.app && p.hasCall

        if (!p.hasCall) {
            // Ours has gone for theirs, or Telecom has not placed it yet, and can still do that.
            if (elsewhere) end(if (line.seen) "remote_hangup" else "phone_busy", now)
            // A handover between networks can hide a living call for a moment, so one look is not enough.
            val since = idleSince ?: now.also { idleSince = it }
            val age = now - line.dialedAt
            val patience = when {
                line.seen && p.app -> 0         // another app has got the audio
                ending && !elsewhere -> FREED_MS
                else -> QUIET_MS
            }
            if (now - since < patience) return false
            if (line.seen || ending && age >= lateMs)
                leave(if (state == CallState.ACTIVE || line.incoming) "remote_hangup" else if (rang) "no_answer" else "not_connected", now)
            else if (age >= Line.APPEAR_MS) end("not_connected", now)
            return false
        }
        idleSince = null
        if (appCall) {
            // Telecom has put ours on hold for it. When they are done, ours is the only one left and has to end.
            if (outgoing) this.line = line.seen(now)
            end("remote_hangup", now)
            return false
        }
        if (p.foreground != 0 && p.background != 0) {
            mayHaveGone(now)
            val going = p.background == PhoneState.DISCONNECTING
            // They are changing the two over, and from now on somebody at the phone looks after ours.
            if (line.seen && p.foreground == PhoneState.HOLDING && !going) return leave("remote_hangup", now)
            // Usually theirs has the line, with ours on hold or going, and if only one is left after that, it is theirs. But they may
            // have pressed the red button, then Telecom takes ours off hold. And as long as ours is not on hold yet, the network can
            // still refuse that, then it is theirs that goes. Over 2G or 3G ours is shown on hold before the network has agreed to it.
            val theirsStays = p.foreground != PhoneState.DISCONNECTING && p.foreground != PhoneState.HOLDING &&
                (p.background == PhoneState.HOLDING || going)
            dialling = outgoing
            // With both on hold somebody is changing them over, so if ours comes off hold now, it is not Telecom that does it.
            val backBy = if (other == PhoneState.HOLDING) now - 1 else if (theirsStays) null else now + RESUME_MS
            // The one on the SIM of ours is ours, even if no look has shown it before.
            this.line = (if (outgoing || p.otherCall && !theirs) line.seen(now) else line).copy(taken = true, beside = p.otherCall, backBy = backBy)
            end("remote_hangup", now)
            return false
        }
        if (other == PhoneState.HOLDING) {
            // Ours has the line, and theirs waits on the other SIM. If they have changed over to ours, they look after it now. But if it
            // is still being dialled, Telecom has put them on hold for it: they were just quicker. The key hits ours, and they are back.
            if (line.taken && line.seen || active && !ending) return leave("remote_hangup", now)
            end("phone_busy", now)
        }
        if (another) return leave("remote_hangup", now)
        if (line.taken) {
            if (line.seen) return oneLeft(p, line, lastLook, now)
            if (outgoing) this.line = line.seen(now).copy(taken = false)        // they are done, and here it comes after all
            else if (now - line.dialedAt >= lateMs) leave("phone_busy", now)
            return false
        }
        if (theirs) {
            if (line.seen) return leave("remote_hangup", now)
            this.line = line.copy(taken = true)
            end("phone_busy", now)
            return false
        }
        this.line = line.seen(now)
        when (p.foreground) {
            PhoneState.ALERTING -> rang = true
            PhoneState.ACTIVE -> active = true
            PhoneState.DISCONNECTING -> closing = true
        }
        if (ending) return hitsOurs(p) && mayPress(now)
        when (p.foreground) {
            PhoneState.ALERTING -> advance(CallState.RINGING)
            PhoneState.ACTIVE -> advance(CallState.ACTIVE)
        }
        return false
    }

    /**
     * Android has been asked to answer ours, and it is not on. It rings until the network has agreed. Anything else that is on the
     * phone by now is somebody else's, and as long as there is something, no key may be pressed: nobody knows which one it would hit.
     */
    private fun stillRings(p: PhoneState, now: Long): Boolean {
        appCall = p.app
        if (handsOff) end("phone_busy", now)        // somebody at the phone talks
        if (p.rings || p.ringing == PhoneState.DISCONNECTING) {
            idleSince = null
            return ending && onlyRings && mayPress(now)
        }
        val since = idleSince ?: now.also { idleSince = it }
        // It is not to be seen for a moment between the two, even after our own hang-up if that came too late. But whoever dials on
        // that SIM could only do it once ours was gone.
        if (p.hasCall || now - since >= QUIET_MS) leave("missed", now)
        return false
    }

    /** `ended` is reported once the line is free, or when a call that never showed up has been waited for long enough. */
    fun visible(now: Long) = when {
        !ending -> state
        over || handsOff || line?.seen == false && now - endedAt >= PATIENCE_MS -> CallState.ENDED
        else -> state
    }

    /**
     * There were two calls, ours on hold. If ours is the one that goes, theirs just stays active. But once theirs has been seen
     * to go, the one that is left is ours, with nobody on it: on hold, or active again, for Telecom does that by itself when they
     * press the red button. If it becomes active later than that, somebody at the phone has taken it back.
     *
     * All that can be wrong: over 2G or 3G nobody sees that they change the two over, and for a third caller Telecom hangs up the
     * one on hold. So before the key is pressed, the call log has to say that ours is not over. It also tells whose the active one
     * is if theirs was still being dialled: answered just as ours went, or not put through, and then ours is back.
     */
    private fun oneLeft(p: PhoneState, line: Line, lastLook: Long, now: Long): Boolean {
        if (p.foreground == PhoneState.DISCONNECTING) return false
        val canBeOurs = p.foreground == 0 || p.foreground == PhoneState.HOLDING || (dialling || line.beside) && p.foreground == PhoneState.ACTIVE
        val backBy = line.backBy ?: if (canBeOurs) now + (if (line.beside) RESUME_MS else TAKE_BACK_MS) else return leave("remote_hangup", now)
        if (p.foreground != 0 && lastLook > backBy && backBy != Line.IS_BACK) return leave("remote_hangup", now)
        val alone = now - (aloneAt ?: now.also { aloneAt = it })
        val early = p.foreground == 0 && now < backBy + HELD_MS || alone < LOG_MS || !hitsOurs(p)
        val press = !early && notEnded
        if (!early && !notEnded) {
            val ended = hasEnded(line)
            if (ended == true) return leave("remote_hangup", now)
            // To ask takes a second, and a lot can happen in that time. So the key has to wait for the next look.
            notEnded = ended == false || ++unanswered >= LOG_TRIES
        }
        this.line = line.copy(taken = !press, backBy = if (press) null else if (p.foreground == 0) backBy else Line.IS_BACK)
        return press && mayPress(now)
    }

    private fun mayHaveGone(now: Long) {
        aloneAt = now
        notEnded = false
    }

    /** The key ends the call in the foreground. Without one it rejects a ringing call, and only then ends one on hold. */
    private fun hitsOurs(p: PhoneState) =
        if (p.foreground != 0 && p.foreground != PhoneState.HOLDING) p.foreground != PhoneState.DISCONNECTING
        else p.ringing == 0 && p.other == 0

    private fun advance(next: CallState) { if (next > state) state = next }

    private fun leave(why: String, now: Long): Boolean {
        over = true
        end(why, now)
        return false
    }

    private fun mayPress(now: Long, pause: Long = if (presses < 10) PRESS_AGAIN_MS else PRESS_SLOWLY_MS): Boolean {
        pressedAt?.let { if (now - it < pause) return false }
        pressedAt = now
        presses++
        return true
    }

    private companion object {
        const val ACCEPT_MS = 3_000L        // Android has been asked to answer: it should have done something within this,
        const val ANSWER_MS = 10_000L       // and the call should be on within this
        const val BLINK_MS = 4_000L         // no other call can have taken the place of ours within this. To ask Android can take 3 s.
        const val STUCK_MS = 75_000L        // if the dial command hangs, a call is caught within this: Android restarts itself after 60 s of that
        const val QUIET_MS = 1_500L         // no call for this long: the other side has hung up
        const val FREED_MS = 400L           // the same after our own hang-up
        const val RESUME_MS = 10_000L       // Telecom takes a call off hold by itself within this, even over a bad network
        const val TAKE_BACK_MS = 3_000L     // the same if it is not certain that it does: later it was somebody at the phone
        const val HELD_MS = 25_000L         // after that, the time for somebody at the phone to take a held call back
        const val LOG_MS = 2_000L           // the call log knows about the end of a call within this, less than TAKE_BACK_MS
        const val LOG_TRIES = 10            // if it cannot be read, what telephony has shown has to do
        const val BLIND_MS = 20_000L        // telephony could not be read for this long
        const val PATIENCE_MS = 6_000L      // the server waits 8 s for `ended`
        const val PRESS_AGAIN_MS = 1_500L
        const val PRESS_SLOWLY_MS = 15_000L // if nobody can see what the last one did, or it does not seem to help
    }
}
