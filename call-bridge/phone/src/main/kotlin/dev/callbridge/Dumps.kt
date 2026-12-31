package dev.callbridge

/** The calls of one SIM slot as precise call states; 0 where there is no call. */
data class Slot(val foreground: Int = 0, val background: Int = 0, val ringing: Int = 0) {
    /** One that was dialled or answered, not one that only rings. */
    val call get() = if (foreground != 0) foreground else background
    val outgoing get() = foreground == PhoneState.DIALING || foreground == PhoneState.ALERTING
}

/**
 * Precise call states; 0 where there is no call. [app]: another app is in a call, says the audio mode.
 * [other]: what the other SIM has, as far as the rest does not say it, see [of]. That is somebody else's for certain.
 * [stale]: what is left of [Line.stale].
 */
data class PhoneState(
    val foreground: Int = 0, val background: Int = 0, val ringing: Int = 0, val app: Boolean = false, val other: Int = 0,
    val stale: Map<Int, Slot> = emptyMap(),
) {
    /** A SIM call that was dialled or answered, not one that only rings. */
    val hasCall get() = foreground != 0 || background != 0
    /** The same on the other SIM. */
    val otherCall get() = other != 0 && other != INCOMING
    val idle get() = !hasCall && ringing == 0 && other == 0 && !app
    /** Somebody calls, and nobody has answered. */
    val rings get() = !hasCall && (ringing == INCOMING || ringing == WAITING)
    /** The same, and there is nothing else on the phone. */
    val onlyRings get() = rings && other == 0 && !app
    /** A call that has rung here is on. One that is being dialled has never rung. */
    val answered get() = (if (background != 0) background else foreground).let { it != 0 && it != DIALING && it != ALERTING }

    companion object {
        const val ACTIVE = 1
        const val HOLDING = 2
        const val DIALING = 3
        const val ALERTING = 4
        const val INCOMING = 5
        const val WAITING = 6           // it has come in during another call, and stays that when it is the only one left
        const val DISCONNECTING = 8

        /**
         * All slots in one. Without [line], or if nobody knows its slot, the first slot with a call counts. Else ours can only be in
         * its own slot, and if the other SIM has a call as well, there are two calls, as on one SIM: theirs in front, ours behind.
         * That says nothing about a call there while ours cannot be seen, or has the line itself, or about one that only rings there.
         * Those are in [other]. Null if the slot of our call is missing.
         *
         * [late]: Telecom has a call, and ours was dialled [Line.LATE_MS] ago. If its slot still shows just what it did before, ours can
         * have got that far while nobody could look, or is about to be placed. In both cases the key hits it, unless the other SIM has
         * a call: then that is the one Telecom has.
         */
        fun of(slots: Map<Int, Slot>, line: Line? = null, late: Boolean = false): PhoneState? {
            fun all(of: Collection<Slot>): Slot {
                fun first(what: (Slot) -> Int) = of.map(what).firstOrNull { it != 0 } ?: 0
                return Slot(first(Slot::foreground), first(Slot::background), first(Slot::ringing))
            }
            val slot = line?.slot ?: return all(slots.values).let { PhoneState(it.foreground, it.background, it.ringing) }
            val stale = line.stale.filter { (id, was) -> slots[id] == was }
            val rest = all((slots - slot - stale.keys).values)
            val theirs = rest.call
            val own = (slots[slot] ?: return null).let { if (slot in stale && !(late && theirs == 0 && it.foreground != DISCONNECTING)) Slot() else it }
            val other = if (theirs == 0 && rest.ringing != 0) INCOMING else theirs
            val seen = PhoneState(own.foreground, own.background, own.ringing, other = other, stale = stale)
            return when {
                theirs == 0 || own.call == 0 || own.foreground != 0 && own.background != 0 -> seen
                own.foreground != 0 && own.foreground != HOLDING && (theirs == HOLDING || theirs == DISCONNECTING) -> seen
                // Both on hold: they are changing over. The key could hit either then, so theirs counts as the one in front.
                else -> seen.copy(foreground = if (theirs == HOLDING) ACTIVE else theirs, background = own.call)
            }
        }
    }
}

/**
 * Telephony can lose a call without saying so, and would then show it for ever: ours would never end, and the phone would stay
 * busy. But Telecom puts the audio into call mode for every call that was dialled or answered, even for one on hold. One
 * without that is none, once it has lasted for a while. A ringing phone that is set to silent has no such mode either.
 */
class Ghosts(private val now: () -> Long) {
    private var ghost: PhoneState? = null
    private var since = 0L

    fun without(p: PhoneState, callMode: Boolean): PhoneState {
        val call = p.copy(ringing = 0, app = false)
        if (!p.hasCall || callMode) ghost = null
        else if (call != ghost) {
            ghost = call
            since = now()
        }
        return if (ghost == null || now() - since < GHOST_MS) p else p.copy(foreground = 0, background = 0)
    }

    private companion object { const val GHOST_MS = 10_000L }
}

/** A call that rings on a SIM. [since]: the first look that has shown it. [number]: as Android has it, empty if it does not know. */
data class Ring(val slot: Int, val since: Long, val number: String)

/**
 * Tells one call that rings from the next. Telephony has no name for them, only the number, and that can come late or not at all.
 * One that is not to be seen for a moment, or as long as every look fails, is still the same: no caller tries again that quickly.
 */
class Rings(private val now: () -> Long) {
    /** The last one on each SIM, and when it was seen last, null once it has been answered. */
    private var seen = emptyMap<Int, Pair<Ring, Long?>>()
    private var talking = emptySet<Int>()       // the SIMs that had a call at the last look
    private var looked = false
    /** Those that the last look has shown. */
    var list = emptyList<Ring>()
        private set

    /** There is no call on the phone. Whoever rings next is somebody else. */
    fun forget() { seen = emptyMap() }

    /** [line]: our call, or the one on offer. If it is being answered, what the first look of a new process shows on its SIM is that call. */
    fun look(slots: Map<Int, Slot>, numbers: Map<Int, String>, line: Line? = null) {
        val t = now()
        // Nobody dials on a SIM that rings. So whoever rang there is on now, and if something still rings, it is the next one.
        val before = talking
        talking = slots.filterValues { it.call != 0 }.keys
        seen = seen.mapValues { (slot, it) -> if (slot in talking - before) it.first to null else it }
        list = slots.filter { (_, s) -> PhoneState(ringing = s.ringing).rings }.keys.map { slot ->
            val number = numbers[slot].orEmpty()
            val same = seen[slot]?.takeIf { (ring, at) ->
                // The next one can have a number that is not there yet.
                at != null && ring.canBe(number) && (ring in list || t - at < GAP_MS && (number.isNotEmpty() || ring.number.isEmpty()))
            }?.first
            val since = if (!looked && line?.rings == true && line.slot == slot) line.dialedAt else t
            same?.copy(number = number.ifEmpty { same.number }) ?: Ring(slot, since, number)
        }
        seen = seen + list.associate { it.slot to (it to t) }
        looked = true
    }

    /** The network can write the same number in another way later on, with the country code for one. */
    private fun Ring.canBe(number: String) = this.number.isEmpty() || number.isEmpty() || this.number.takeLast(7) == number.takeLast(7)

    /** [p] as seen from [line]: if another one has rung on the same SIM since, that is somebody else's, and so is the call that it becomes. */
    fun own(p: PhoneState, line: Line?): PhoneState {
        val last = if (line?.rings == true) seen[line.slot]?.first else null
        if (last == null || last.since == line?.dialedAt) return p
        val other = if (p.rings) PhoneState.INCOMING else if (p.answered && p.ringing == 0) PhoneState.ACTIVE else return p
        return p.copy(foreground = 0, background = 0, ringing = 0, other = if (p.other == 0) other else p.other)
    }

    private companion object { const val GAP_MS = 1_500L }
}

/** Reads what the phone's own tools print. */
object Dumps {
    private val callState = Regex("""^\s*(?:Phone Id=(\d+)|m(Ringing|Foreground|Background)CallState=(-?\d+))""", RegexOption.MULTILINE)
    private val caller = Regex("""^\s*(?:Phone Id=(\d+)|mCallIncomingNumber=(.*))""", RegexOption.MULTILINE)
    private val callType = Regex("""Row: 0 type=(\d+)""")
    private val imsCause = Regex("""mImsCallDisconnectCause=ImsReasonInfo :: \{(-?\d+)""")
    private val flags = Regex("""flags 0x([0-9a-fA-F]+)""")
    private const val INCALL_MUSIC = 0x10000L

    /**
     * `dumpsys telephony.registry`, one block per SIM slot, which begins with `Phone Id=`.
     * -1 (never set) and 7 (disconnected, may stay behind after a call) mean no call. Null if the dump is unusable.
     */
    fun slots(dump: String): Map<Int, Slot>? {
        val found = mutableMapOf<Int, Slot>()
        var slot = -1
        for (m in callState.findAll(dump)) {
            val (id, call, state) = m.destructured
            if (id.isNotEmpty()) {
                slot = id.toInt()
                continue
            }
            val value = state.toInt().takeUnless { it == -1 || it == 7 } ?: 0
            val s = found[slot] ?: Slot()
            found[slot] = when (call) {
                "Ringing" -> s.copy(ringing = value)
                "Foreground" -> s.copy(foreground = value)
                else -> s.copy(background = value)
            }
        }
        return found.takeUnless { it.isEmpty() || -1 in it }
    }

    /** From the same dump: the number of whoever rings, for each SIM slot that has one. Never to be logged. */
    fun callers(dump: String): Map<Int, String> {
        val found = mutableMapOf<Int, String>()
        var slot = -1
        for (m in caller.findAll(dump)) {
            val (id, number) = m.destructured
            if (id.isNotEmpty()) slot = id.toInt() else setting(number)?.let { found[slot] = it }
        }
        return found
    }

    /** `content query --projection type` in the call log: what became of the first call that it names, see [android.provider.CallLog.Calls.TYPE]. */
    fun callType(rows: String) = callType.find(rows)?.groupValues?.get(1)?.toInt()

    /** Why the last call over 4G or 5G has ended, one number for each SIM slot: android.telephony.ims.ImsReasonInfo has the list. */
    fun endCodes(dump: String) = imsCause.findAll(dump).joinToString("/") { it.groupValues[1] }

    /** What the tools print as `null` or not at all is not set. */
    fun setting(text: String) = text.trim().takeUnless { it.isEmpty() || it == "null" }

    /** `dumpsys audio`: does anybody want the mode for calls, even if a wish of somebody else lies on top of it? */
    fun callModeWanted(dump: String) = "- Mode: MODE_IN_CALL" in dump

    /** The same for the mode of a call in an app. One that has only forgotten to take its wish back is not active. */
    fun appTalks(dump: String) = dump.split("- Mode: ").any {
        it.startsWith("MODE_IN_COMMUNICATION") && it.substringAfter("- Active: ", "").startsWith("true")
    }

    /**
     * `dumpsys telecom`: is the call that Telecom has in front one of an app? The keys and [ShellContext.acceptCall] go to that one, and
     * among calls that ring it is the one that began first.
     */
    fun appInFront(dump: String) = dump.substringAfter("Foreground call:", "").trimStart().substringBefore('\n')
        .let { it.startsWith("[Call id=") && "com.android.phone/" !in it }

    /** `dumpsys media.audio_flinger`: is the output into the modem open as in-call music, and running? */
    fun uplinkRunning(dump: String): Boolean {
        var running = false
        var modem = false
        for (line in dump.lineSequence()) when {
            "Standby: " in line -> running = "Standby: no" in line
            "Output devices:" in line -> modem = "TELEPHONY_TX" in line
            "AudioStreamOut:" in line && modem && running -> {
                val value = flags.find(line)?.groupValues?.get(1)?.toLong(16) ?: 0
                if (value and INCALL_MUSIC != 0L) return true
            }
        }
        return false
    }
}
