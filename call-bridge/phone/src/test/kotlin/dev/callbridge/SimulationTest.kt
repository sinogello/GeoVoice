package dev.callbridge

import android.provider.CallLog.Calls.INCOMING_TYPE
import android.provider.CallLog.Calls.MISSED_TYPE
import android.provider.CallLog.Calls.OUTGOING_TYPE
import android.provider.CallLog.Calls.REJECTED_TYPE
import dev.callbridge.PhoneState.Companion.ACTIVE
import dev.callbridge.PhoneState.Companion.ALERTING
import dev.callbridge.PhoneState.Companion.DIALING
import dev.callbridge.PhoneState.Companion.DISCONNECTING
import dev.callbridge.PhoneState.Companion.HOLDING
import dev.callbridge.PhoneState.Companion.INCOMING
import dev.callbridge.Sim as Card
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.OutputStream
import java.io.PrintStream
import java.util.concurrent.ConcurrentSkipListMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.stream.IntStream
import kotlin.random.Random

private const val WAITING = -1      // not on the line yet, telephony does not show it
private const val HIDDEN = -2       // just answered, and telephony does not show it for a moment
private const val QUERY_TICKS = 4   // the command that reads the call log takes a second, and life goes on
private val CALLERS = listOf("13800138000", "+8613800138000", "95588", "10086", "")

/**
 * A phone with a life of its own: calls take their time, strangers ring, somebody at the phone answers them or dials, changes
 * over from one call to the other or answers a third, readings and key presses get lost. It knows which call is whose, so it
 * can tell when the bridge touches the wrong one.
 *
 * With [two] SIMs somebody's call can be on either of them. It draws more random numbers then, so with one SIM nothing changes.
 * [left]: telephony has lost a call on the SIM that ours goes out from, long ago. [blindMs]: nobody can see how ours goes out.
 *
 * If [calling], nothing is dialled from here. Somebody rings all the time, and it is ours once the bridge has it answered.
 */
private class LivePhone(
    private val world: World, private val random: Random, private val two: Boolean, left: Slot?, private val blindMs: Long,
    private val calling: Boolean,
) : Phone {
    /**
     * [ours]: the bridge has dialled or answered it, and nobody at the phone looks after it. [app]: a call in another app. [madeAt]: it
     * will be in the call log with this time. [then]: gets this state as soon as our call has left the line.
     */
    private class Sim(
        state: Int, var ours: Boolean, var nextAt: Long, val app: Boolean = false, val madeAt: Long? = null, var then: Int? = null,
        val slot: Int = 0, val number: String = "",
    ) {
        val cameIn = state == INCOMING
        var unanswered = cameIn
        var state = state
            set(to) {
                field = to
                if (to != ACTIVE) return
                unanswered = false
                if (seems == PhoneState.WAITING) seems = null
            }
        var bridged = ours          // whoever looks after it now
        var asked = false           // Android is about to answer it
        var unwanted = false        // the owner does not want it
        var numberAt = 0L           // telephony knows the number,
        var shown = ""              // which is what the last look has shown of it
        var telecomAt = 0L          // Telecom has let it through, and it rings
        var lookBefore = 0L         // the last look before it was there
        var goneAt = 0L
        var shared = false          // somebody at the phone has talked on it and put it on hold again: it may end or stay
        var aloneAt = 0L            // the other call has gone, this one is on hold,
        var seenAlone: Long? = null // a look has shown that,
        var sureMs = 0L             // after so long it is not Telecom that takes it off hold,
        var resuming = false        // and Telecom is taking it off hold,
        var wanted = false          // or somebody at the phone is,
        var inFront = false         // which can show in the place of the active call
        var behind = false          // not on hold, but shown in that place
        var rejected = false        // Telecom lets nobody ring on the other SIM while ours is being dialled, or somebody else rings
        var seems: Int? = null      // what telephony shows, if that is not its state
        val look get() = seems ?: state
    }

    /** No 4G. Telephony does not show then that a call is being hung up, and shows ours on hold before the network has agreed to it. */
    private val gsm = listOf(random.nextInt(4) == 0, two && random.nextInt(4) == 0)

    /** The one that ours is on. */
    var slot = if (two) random.nextInt(2) else 0
        private set
    private fun anySlot() = if (two) random.nextInt(2) else 0
    private fun beside(c: Sim) = c.slot != slot && !c.app
    /** What telephony has lost there long ago. It shows that until something happens on this SIM. */
    private val stale = listOfNotNull(
        left?.let { slot to it }, if (two && random.nextInt(8) == 0) 1 - slot to Slot(random.nextInt(2) * ACTIVE, HOLDING) else null,
    ).toMap().toMutableMap()

    private val calls = mutableListOf<Sim>()
    private var showsUpAt: Long? = null
    private var madeAt = 0L
    private val plans = mutableListOf<Pair<Long, () -> Unit>>()
    /** When each call was made, since when its entry can be read, and what became of it. */
    private val callLog = mutableListOf<Triple<Long, Long, Int>>()
    /** The last call on each SIM that is over. */
    private val last = mutableMapOf<Int, Sim>()
    /** The call log did not answer when it was last asked. */
    private var unlogged = false
    private var news = 0
    private var lost = false
    private var overlooked = false
    private var unread = false
    private var lookedAt = 0L
    private var pressing = false
    private var strangersMayCall = false
    private var strangerSeen = false
    private var secondSeen = false      // two calls in one look
    /** Telephony can be read and the key works. */
    var healthy = true
    private var watchedSince = 0L
    private var failedAt = 0L           // the key did not get through
    private var rings = Rings { world.time }
    /** The bridge looks only to say in the hello whether the phone is busy. Whoever watches our call does not hear of that. */
    var aside = false
    /** The last one that the bridge has offered, */
    private var offered: Sim? = null
    /** and the one that it takes for that by now: nobody could see that the one has gone and the other come. */
    private var passing: Sim? = null
    /** One that rings, and has had the phone to itself for so long. */
    private var alone: Sim? = null
    private var aloneSince = 0L

    val counts = sortedMapOf<String, Int>()
    var mistake: String? = null
    /** What makes this look just like something else, so that whatever the bridge does is a guess. */
    var blurred: String? = null
    /** The last look showed a stranger on the line. */
    var strangerOnLine = false

    /** Our call is up or on its way, and nobody at the phone is looking after it. One that is being hung up needs nobody. */
    val oursAlive get() = showsUpAt != null || calls.any { it.ours && !it.shared && it.state != DISCONNECTING }
    val strangers get() = calls.any { !it.ours }
    /** One that Telecom has not let through yet does not count, so the bridge takes it for a new one later. */
    val inCall get() = calls.any { world.time >= it.telecomAt }.also { if (!it) for (c in calls) c.unwanted = false }
    /** Somebody's call could be taken for ours. On the other SIM it cannot. */
    private val confusing get() = calls.any { !it.ours && !beside(it) }

    /** The latest events, for the message when a run fails. */
    val story = ArrayDeque<String>()
    private var shown: PhoneState? = null

    private fun tell(what: String) {
        story += "%.2f s %s".format((world.time - 1_000_000) / 1000.0, what)
        if (story.size > 25) story.removeFirst()
    }

    private fun count(what: String) { counts.merge(what, 1, Int::plus) }
    private fun blur(why: String) { if (blurred == null) blurred = why }
    private fun soon() = world.time + random.nextLong(500, 90_000)
    private fun plan(inMs: Long, what: () -> Unit) { plans += world.time + inMs to what }

    /**
     * From now on the guard watches the phone. It does not know how far our call had got, so one that somebody dials just then
     * looks like ours. Nor that somebody was dialling, and the network could still refuse to put ours on hold, or just has.
     */
    fun watchAnew() {
        watchedSince = world.time
        lookedAt = 0
        rings = Rings { world.time }
        val here = calls.filterNot(::beside)
        val dialled = here.any { it.state == WAITING || it.state == ACTIVE && it.seems == HOLDING } || news > 0 && calls.none { it.ours } && here.any { it.state == DIALING }
        val refused = news > 0 && shown?.let { it.foreground == DIALING && it.background == HOLDING } == true && calls.all { it.ours }
        if ((dialled || refused) && world.limits.line != null) blur("dialled as the daemon died")
        if (failedAt == world.time && calls.any { it.unanswered && !it.ours }) blur("the daemon died before it could say that the key had failed")
    }

    /** What happens at the phone. Each change that the bridge could have seen is news. */
    private fun happens(event: () -> Unit) {
        fun view() = calls.filterNot { it.state == WAITING || it.state == HIDDEN || it.app && it.state == INCOMING }.map { it to it.look }
        val before = view()
        event()
        if (view() == before) return
        stale.keys.removeAll { id -> calls.any { !it.app && it.slot == id && it.state != WAITING } }
        world.media.silent = false          // Android sets the volume, and with it goes the mute
        news++
        tell("phone: " + calls.joinToString {
            (if (it.ours) "ours" else if (it.app) "app" else "theirs") + (if (beside(it)) " on the other SIM" else "") + " ${it.state}" +
                (it.seems?.let { s -> " shown as $s" } ?: "") + (if (it.unanswered && calling) " from ${it.number}" else "")
        }.ifEmpty { "no call" })
    }

    fun live(strangersMayCall: Boolean) {
        this.strangersMayCall = strangersMayCall
        val t = world.time
        if (showsUpAt?.let { t >= it } == true) {
            showsUpAt = null
            if (calls.isEmpty()) happens { calls += Sim(DIALING, true, t + random.nextLong(200, 6_000), madeAt = madeAt, slot = slot) }
            else if (two) happens(::comesSecond)
        }
        for (due in plans.filter { t >= it.first }) { plans -= due; happens(due.second) }
        for (c in calls.toList()) if (t >= c.nextAt && c in calls) happens {
            c.nextAt = soon()
            when (c.state) {
                WAITING -> c.state = DIALING
                DIALING -> c.state = ALERTING
                ALERTING -> if (random.nextInt(4) != 0) c.state = ACTIVE else if (c.ours || random.nextBoolean()) gone(c) else hangUp(c)
                ACTIVE -> if (random.nextInt(3) == 0) if (c.ours || random.nextBoolean()) gone(c) else hangUp(c)
                DISCONNECTING -> gone(c)
                INCOMING -> when {
                    c.rejected || if (c.asked) random.nextInt(8) == 0 else random.nextBoolean() -> { if (c.ours) count("gave up while it was answered"); gone(c) }
                    calling && !c.asked && random.nextInt(3) == 0 -> { count("declined at the phone"); hangUp(c) }
                    else -> {
                        if (c.ours && !c.asked) c.shared = true         // somebody at the phone has answered it
                        answer(c)
                        if (c.asked && c.state == ACTIVE && random.nextInt(4) == 0) { c.state = HIDDEN; c.nextAt = t + random.nextLong(250, 1_000) }
                    }
                }
                HIDDEN -> c.state = ACTIVE
                HOLDING -> when {
                    c.resuming -> { count("came back by itself"); comesToFront(c) }
                    c.wanted -> comesToFront(c)
                    calls.size > 1 || !c.bridged && random.nextBoolean() ->
                        if (plans.isEmpty() && random.nextInt(3) == 0) { count("ended on hold"); gone(c) }
                    !c.bridged -> c.state = ACTIVE
                    // Once the bridge has begun to hang it up, it is too late for that.
                    t - c.aloneAt > c.sureMs + 2_000 && !pressing && random.nextBoolean() -> {
                        c.state = ACTIVE
                        // If no look has shown the other call, the bridge has not given up ours, and just goes on with it.
                        if (secondSeen) {
                            // Without a look in all that time, it could have come back by itself.
                            if (c.seenAlone.let { it == null || lookedAt - it <= c.sureMs }) blur("taken back by hand unseen")
                            c.ours = false      // somebody looks after it now
                            count("taken back by hand")
                        }
                    }
                }
            }
        }
        val front = calls.firstOrNull { it.state == ACTIVE }
        val held = calls.firstOrNull { it.state == HOLDING && !it.resuming && !it.wanted }
        val both = front != null && held != null && calls.size == 2 && !front.app && !held.app && plans.isEmpty()
        if (strangersMayCall && both) when (random.nextInt(400)) {
            0, 1 -> happens { changesOver(front!!, held!!) }
            2, 3 -> happens { calls += listOfNotNull(caller()) }
        }
        val waiting = calls.filter { it.state == HOLDING && !it.resuming && !it.wanted && !it.app }
        if (two && strangersMayCall && waiting.size == 2 && calls.size == 2 && plans.isEmpty() && random.nextInt(100) == 0)
            happens { count("both on hold"); takesOffHold(waiting.random(random)) }
        if (strangersMayCall && if (calling) calls.size < 2 else !strangers) when (random.nextInt(if (!calling) 2_000 else if (calls.isEmpty()) 200 else 1_000)) {
            0, 1, 2 -> happens(::somebodyRings)
            3 -> calls += Sim(INCOMING, false, t + random.nextLong(1_000, 20_000), app = true).apply { telecomAt = t }
            4 -> happens(::dials)
            in 5..8 -> if (calling) happens(::somebodyRings)
        }
        fun declined(c: Sim) = c.unwanted || c === passing && offered?.unwanted == true
        val now = calls.singleOrNull()?.takeIf { calling && healthy && !world.limits.running && it.state == INCOMING && !it.app && !it.rejected && !declined(it) && inCall }
        if (now !== alone) { alone = now; aloneSince = t }
    }

    /**
     * The bridge offers the one that rings. It cannot see whether an app has begun to ring since, or has a call on hold, or somebody is
     * about to dial, and need not wait for one that is going.
     */
    fun offered() {
        count("offered")
        offered = calls.filterNot { it.look == DISCONNECTING || it.state == WAITING || it.app && it.state in setOf(INCOMING, HOLDING) }
            .singleOrNull()?.takeIf { it.unanswered && !it.app }
        passing = offered
        if (offered?.unwanted != false) mistake = "offered a call that was not alone, or that the owner does not want"
        if (appInFront) mistake = "offered a call although an app rings first"
    }

    fun unwanted() { offered?.unwanted = true }

    /** Something has gone wrong on the server's side, so it has to be offered again. */
    fun givenBack() { alone = null }

    /** Somebody has had the phone to themselves for so long that the owner must have heard of it. */
    fun unheard(offering: Boolean) = alone.let { it != null && world.time - aloneSince > 8_000 && !(offering && meant(it)) }

    /** Is this the one that was offered, as far as anybody could see? */
    private fun meant(c: Sim) = c === offered || c === passing || replaces(c).also { if (it) blur("another one in its place unseen") }

    /** Nobody has looked in between, and the number does not tell. */
    private fun replaces(c: Sim) = !c.app && passing.let { it != null && it.goneAt > c.lookBefore && it.slot == c.slot && !differ(it.shown, c.shown) }

    private fun differ(a: String, b: String) = a.isNotEmpty() && b.isNotEmpty() && a.takeLast(7) != b.takeLast(7)

    /** Of those that ring, Telecom has the one in front that it heard of first. The answer and the keys go to that one, in whatever app it is. */
    private fun first() = calls.filter { it.unanswered && !it.rejected && world.time >= it.telecomAt }.minByOrNull { it.telecomAt }

    /** See [Dumps.appInFront]. */
    private val appInFront get() = calls.none { !it.unanswered && it.state != HOLDING } && first()?.app == true

    /** Android has been asked to answer. */
    private fun accept() {
        if (appInFront) mistake = "answered a call in an app"
        val c = calls.firstOrNull { it.unanswered && !it.rejected && !it.app } ?: return
        if (!meant(c)) mistake = "answered somebody else"
        if (c.unwanted) mistake = "answered a call that the owner has declined"
        val line = world.limits.line!!
        if (c.madeAt!! !in line.madeFrom..line.madeBy) blur("nobody could see when it began to ring")
        if (!c.ours) { overlooked = false; secondSeen = false; pressing = false; lost = false }
        c.ours = true
        c.bridged = true
        slot = c.slot
        val able = c.state == INCOMING && !c.asked && world.time >= c.telecomAt
        if (!able || random.nextInt(8) == 0) return tell("asked to answer, but did nothing")
        tell("asked to answer")
        c.asked = true
        c.nextAt = world.time + random.nextLong(100, 3_000)
    }

    /** Somebody at the phone has something else to do. If it was ours that they were talking on, nobody looks after it now. */
    private fun putOnHold(c: Sim) {
        if (c.bridged && !c.ours) { c.ours = true; c.shared = true }
        c.state = HOLDING
        c.resuming = false; c.wanted = false; c.inFront = false; c.behind = false; c.seems = null
        c.nextAt = soon()
    }

    /** Null if they do not get through: on one SIM only one can ring at a time. */
    private fun caller(): Sim? {
        val until = world.time + random.nextLong(1_000, 20_000)
        val slot = anySlot()
        if (!calling) return Sim(INCOMING, false, until, slot = slot)
        // Nobody tries again so soon that one call could be taken for the other.
        val before = last[slot]?.takeIf { world.time - it.goneAt < 2_000 }
        val number = CALLERS.filter { before == null || differ(before.shown, it) }.randomOrNull(random)
        if (number == null || calls.any { it.slot == slot && (it.unanswered || it.state == HIDDEN) }) return null
        return Sim(INCOMING, false, until, madeAt = world.time, slot = slot, number = number).apply {
            numberAt = world.time + if (before == null && random.nextInt(4) == 0) random.nextLong(4_000) else 0
            telecomAt = world.time + random.nextLong(100, if (random.nextInt(4) == 0) 3_000 else 500)
            lookBefore = lookedAt
            if (calls.any { it.slot == slot && !it.app }) seems = PhoneState.WAITING
        }
    }

    private fun somebodyRings() {
        val c = caller() ?: return
        calls += c
        if (lost && !beside(c)) blur("rang after a lost key press")
        fun inTheWay(it: Sim) = it.slot != c.slot && !it.app && (it.unanswered || it.ours && it.state in setOf(DIALING, ALERTING))
        if (calls.none(::inTheWay) || random.nextInt(4) == 0) return
        count("rejected by Telecom")
        c.rejected = true
        c.nextAt = world.time + random.nextLong(100, 800)
    }

    /**
     * Ours is placed only now that somebody has begun to talk on the other SIM. Telecom has that call put on hold first, and if that
     * does not work, or if somebody is ringing or dialling, it does not place ours at all.
     */
    private fun comesSecond() {
        val theirs = calls.singleOrNull()?.takeIf { beside(it) && it.state == ACTIVE } ?: return
        count("ours came second")
        val c = Sim(WAITING, true, Long.MAX_VALUE, madeAt = madeAt, slot = slot)
        calls += c
        putsOnHold(theirs, then = {
            c.state = DIALING
            c.nextAt = world.time + random.nextLong(200, 6_000)
        }, refused = { drop(c) })
    }

    /** With two SIMs Telecom waits until the active call is on hold, or for the refusal, before it does anything else. */
    private fun putsOnHold(front: Sim, then: () -> Unit, refused: () -> Unit) {
        front.behind = !gsm[front.slot]
        front.nextAt = Long.MAX_VALUE
        plan(random.nextLong(250, 1_500)) {
            front.behind = false
            if (front.state == ACTIVE && front in calls && random.nextInt(5) == 0) {
                count("hold refused beside")
                front.nextAt = soon()
                refused()
            } else {
                if (front.state == ACTIVE) putOnHold(front)
                front.nextAt = Long.MAX_VALUE
                plan(random.nextLong(50, 800)) {
                    front.nextAt = if (front.state == DISCONNECTING) world.time else soon()
                    then()
                }
            }
        }
    }

    /** Over 4G both are on hold for a moment. Over 2G or 3G nothing shows at all. */
    private fun changesOver(front: Sim, held: Sim) {
        count(if (held.bridged) "changed over to ours" else "changed over")
        if (front.slot != held.slot) {
            held.nextAt = Long.MAX_VALUE
            count(if (held.bridged) "changed over to ours beside" else "changed over beside")
            return putsOnHold(front, then = { if (random.nextInt(6) == 0) { count("resume refused"); held.nextAt = soon() } else takesOffHold(held) }, refused = { held.nextAt = soon() })
        }
        putOnHold(front)
        if (held.bridged) held.ours = false
        if (gsm[held.slot]) return comesToFront(held)
        held.wanted = true
        held.inFront = true
        held.nextAt = world.time + random.nextLong(250, 1_200)
    }

    private fun takesOffHold(c: Sim) {
        if (c.bridged) c.ours = false
        c.wanted = true
        c.inFront = !gsm[c.slot]
        c.nextAt = world.time + random.nextLong(250, 1_200)
    }

    private fun comesToFront(c: Sim) {
        c.state = ACTIVE
        c.resuming = false; c.wanted = false; c.inFront = false
        c.nextAt = soon()
    }

    /** The network allows two calls. So Telecom hangs up the one on hold, then has the active one put on hold, and then answers. */
    private fun answersThird(c: Sim, front: Sim, held: Sim) {
        count(if (held.bridged) "third caller instead of ours" else "third caller")
        hangUp(held)
        held.behind = true
        front.nextAt = Long.MAX_VALUE
        c.nextAt = Long.MAX_VALUE
        plan(random.nextLong(200, 2_000)) {
            held.behind = false
            putOnHold(front)
            front.nextAt = Long.MAX_VALUE
            plan(maxOf(random.nextLong(250, 1_500), held.nextAt - world.time + 10)) { c.state = ACTIVE; c.nextAt = soon(); front.nextAt = soon() }
        }
    }

    private fun drop(c: Sim) {
        if (!calls.remove(c)) return
        c.goneAt = world.time
        if (!c.app) last[c.slot] = c
        val type = if (!c.cameIn) OUTGOING_TYPE else if (!c.unanswered) INCOMING_TYPE else if (c.state == DISCONNECTING) REJECTED_TYPE else MISSED_TYPE
        c.madeAt?.let { callLog += Triple(it, world.time + random.nextLong(50, 1_000), type) }
    }

    private fun leftOnHold(c: Sim, sureMs: Long = 3_000) {
        c.aloneAt = world.time
        c.seenAlone = null
        c.sureMs = sureMs
    }

    private fun gone(c: Sim) {
        drop(c)
        // Before the active one is put on hold for a third caller, telephony already shows it in that place.
        if (c.behind) calls.firstOrNull { it.state == ACTIVE }?.behind = true
        if (plans.isNotEmpty() || c.state == INCOMING || calls.any { it.state in setOf(ACTIVE, DIALING, ALERTING) }) return
        for (n in calls) n.then?.let {
            n.then = null
            if (it == ACTIVE && gsm[n.slot]) plan(random.nextLong(400, 1_200)) { if (n in calls) comesToFront(n) }      // only now is it answered
            else if (it == ACTIVE) comesToFront(n)
            else n.nextAt = world.time + random.nextLong(200, 1_500)        // it has to be placed yet
        }
        // Whoever presses the red button in a second SIM call gets the first one back. Otherwise ours stays on hold.
        if (!c.unanswered) calls.firstOrNull { it.state == HOLDING }?.let {
            leftOnHold(it, if (c.slot == it.slot) 3_000 else 10_000)
            it.resuming = !c.app && c.state == DISCONNECTING
            it.inFront = it.resuming && !gsm[it.slot] && random.nextBoolean()
            if (it.resuming) it.nextAt = world.time + random.nextLong(100, if (!gsm[it.slot] && random.nextInt(4) == 0) 8_000 else 2_000)
        }
    }

    /** Puts our call on hold or ends it. One that is still being dialled cannot be held. */
    private fun answer(c: Sim) {
        val others = calls - c
        if (others.any { it.state == HIDDEN }) { c.nextAt = world.time + 500; return }
        if (others.size == 2) {
            val front = others.firstOrNull { it.state == ACTIVE }
            val held = others.firstOrNull { it.state == HOLDING && !it.resuming && !it.wanted }
            return if (front != null && held != null) answersThird(c, front, held) else gone(c)
        }
        val theirs = others.firstOrNull { !it.ours }
        if (theirs != null) {
            if (theirs.unanswered) { c.state = ACTIVE; return }
            if (theirs.state != ACTIVE && theirs.state != HOLDING) return gone(c)
            putOnHold(theirs)
            c.state = ACTIVE
            return
        }
        val ours = others.firstOrNull()
        if (ours != null) count(if (c.app) "answered in an app" else "answered")
        if (ours != null && beside(c)) {
            count("answered beside")
            if (ours.state in setOf(DIALING, ALERTING) && random.nextBoolean()) return      // Telecom refuses, and it rings on
            if (ours.state == ACTIVE && random.nextBoolean()) {
                c.nextAt = Long.MAX_VALUE
                return putsOnHold(ours, then = { if (random.nextInt(8) == 0) gone(c).also { leftOnHold(ours, 10_000) } else { c.state = ACTIVE; c.nextAt = soon() } }, refused = { c.nextAt = soon() })
            }
        }
        when (ours?.state) {
            DIALING, ALERTING -> { hangUp(ours); waits(c, ACTIVE) }
            ACTIVE -> if (random.nextBoolean()) { hangUp(ours); waits(c, ACTIVE) } else { putOnHold(ours); c.state = ACTIVE }
            DISCONNECTING -> waits(c, ACTIVE)
            HOLDING -> { ours.resuming = false; ours.inFront = false; c.state = ACTIVE }
            else -> c.state = ACTIVE
        }
    }

    /** Somebody at the phone dials. For an emergency number Telecom drops a call that is still being dialled. */
    private fun dials() {
        val c = Sim(WAITING, false, soon(), madeAt = world.time, slot = anySlot())
        val ours = calls.firstOrNull { it.ours }
        if (showsUpAt != null && !beside(c) || ours?.state == HOLDING || ours?.state == HIDDEN) return
        if (calls.any { if (it.unanswered) it.slot == c.slot else !it.ours }) return
        if (beside(c)) return dialsBeside(c, ours)
        if (gsm[slot] && ours != null && ours.state != ACTIVE) return     // could be taken for ours there, but the key does not end an emergency call
        // As long as ours has not shown up, nobody can tell this one from it. The same if nobody saw how far ours had got.
        val missed = watchedSince > 0 || overlooked && world.limits.line != null
        if (!calling && world.limits.line?.seen == false) blur("dialled before ours showed up")
        if (lost) blur("dialled after a lost key press")
        if (!calling && ours == null && missed) blur("dialled after ours had gone unseen")
        calls += c
        if (ours != null) count("dialled by hand")
        when (ours?.state) {
            DIALING, ALERTING -> { hangUp(ours); waits(c, DIALING) }
            DISCONNECTING -> waits(c, DIALING)
            ACTIVE -> {
                c.state = DIALING
                c.nextAt = Long.MAX_VALUE
                if (gsm[slot]) ours.seems = HOLDING else ours.behind = true
                val heldIn = random.nextLong(250, 1_000)
                if (random.nextInt(4) == 0) plan(random.nextLong(heldIn)) { count("cancelled at once"); drop(c) }
                plan(heldIn) {
                    ours.behind = false
                    if (ours.state == ACTIVE) ours.seems = null
                    if (ours in calls && random.nextInt(4) == 0) {
                        count(if (gsm[slot]) "hold refused over 2G" else "hold refused")
                        drop(c)
                    } else {
                        if (ours.state == ACTIVE) putOnHold(ours)
                        c.nextAt = soon()
                        if (c !in calls) leftOnHold(ours, 10_000)       // Telecom does not care, but could
                    }
                }
            }
            else -> { c.state = DIALING; if (world.limits.line != null) count("dialled by hand right after") }
        }
    }

    /** Nobody can mistake it for ours, whatever has or has not been seen before. */
    private fun dialsBeside(c: Sim, ours: Sim?) {
        if (ours?.state in setOf(DIALING, ALERTING) && random.nextBoolean()) return     // Telecom refuses
        calls += c
        if (ours != null) count("dialled beside")
        when (ours?.state) {
            DIALING, ALERTING -> { hangUp(ours!!); waits(c, DIALING) }
            DISCONNECTING -> waits(c, DIALING)
            ACTIVE -> {
                c.nextAt = Long.MAX_VALUE
                if (random.nextInt(4) == 0) plan(random.nextLong(250, 1_500)) { if (c.state == WAITING) { count("cancelled at once beside"); drop(c) } }
                putsOnHold(ours!!, then = {
                    if (c in calls) { c.state = DIALING; c.nextAt = soon() } else leftOnHold(ours, 10_000)
                }, refused = { drop(c) })
            }
            else -> { c.state = DIALING; if (world.limits.line != null) count("dialled beside right after") }
        }
    }

    private fun waits(c: Sim, then: Int) {
        c.then = then
        c.nextAt = Long.MAX_VALUE
    }

    private fun hangUp(c: Sim) {
        if (gsm[c.slot]) c.seems = c.look
        c.state = DISCONNECTING
        c.nextAt = world.time + random.nextLong(100, 1_500)
    }

    /** What became of the calls that could be ours, the last one first. */
    private fun logged(line: Line): List<Int>? {
        repeat(QUERY_TICKS) { world.time += World.TICK_MS; live(strangersMayCall) }
        unlogged = !healthy && random.nextInt(3) != 0
        if (unlogged) return null
        return callLog.filter { (at, readable) -> at in line.madeFrom..line.madeBy && world.time >= readable && (!line.incoming || readable >= line.dialedAt) }
            .sortedByDescending { it.first }.map { it.third }
    }

    override fun hasEnded(line: Line) = logged(line)?.any { if (!line.incoming) it == OUTGOING_TYPE else if (line.rings) it != OUTGOING_TYPE else it == INCOMING_TYPE }
        ?.also {
            tell("call log: ours is ${if (it) "over" else "not over"}")
            if (it && line.incoming && oursAlive) blur("somebody else called at the same time")
        }

    override fun fate(line: Line) = when (logged(line)?.firstOrNull { it != OUTGOING_TYPE }) {
        REJECTED_TYPE -> "rejected"
        MISSED_TYPE -> "missed"
        INCOMING_TYPE -> "taken"
        else -> null
    }

    override fun rings() = rings.list
    override fun nobodyRings() {
        lookedAt = world.time       // Telecom has
        rings.forget()
    }

    override fun answer() {
        accept()
        if (random.nextInt(8) == 0) repeat(12) { world.time += World.TICK_MS; live(strangersMayCall) }      // it takes all the time it is given
    }

    override fun pressCall(): Boolean {
        if (!healthy && random.nextBoolean()) return false
        count("call key")
        accept()
        return true
    }

    override fun silence() = Unit

    override fun endCodes() = ""

    override fun stale(slot: Int) = stale.toMap()
    override fun sims() = List(if (two) 2 else 1) { Card(2 + it, it, "$it") }

    private fun looked(line: Line?) {
        if (news > 1) overlooked = true
        if (news > 1 && (confusing || strangerSeen) && world.limits.line != null) blur("two changes between two looks")
        // The call log cannot tell then which of the two has ended.
        if (blindMs > 0 && line?.seen == false && calls.any { !it.ours && it.madeAt != null }) blur("dialled while nobody could look")
        // The guard could not look before it was too late for that.
        if (lookedAt == 0L && line?.backBy.let { it != null && it != Line.IS_BACK && it < world.time } && calls.any { it.ours && it.state == ACTIVE })
            blur("came back by itself unseen")
        news = 0
        lookedAt = world.time
        for (c in calls) if (c.state == INCOMING && lookedAt >= c.numberAt) c.shown = c.number
        // Once a look has shown that it does not ring any more, the next one is somebody else.
        passing = calls.find { it.unanswered && replaces(it) } ?: passing?.takeIf { it.unanswered && it.look != DISCONNECTING }
        calls.singleOrNull()?.takeIf { it.state == HOLDING && it.seenAlone == null }?.seenAlone = lookedAt
        strangerSeen = confusing
        strangerOnLine = calls.any { !it.ours && it.state == ACTIVE }
    }

    override fun state(line: Line?): PhoneState? {
        val failed = !healthy && random.nextInt(3) != 0 || line != null && world.time - line.dialedAt < blindMs
        if (!aside) unread = failed
        if (failed) return null
        if (!aside) looked(line)
        val slots = List(2) { n ->
            fun first(which: (Sim) -> Boolean) = calls.firstOrNull { !it.app && it.slot == n && which(it) }?.look ?: 0
            Slot(
                first { if (it.look == HOLDING) it.inFront else it.look in setOf(ACTIVE, DIALING, ALERTING, DISCONNECTING) && !it.behind && !it.unanswered },
                first { it.look == HOLDING && !it.inFront || it.behind },
                first { it.unanswered && it.look > 0 },
            )
        }.withIndex().associate { (n, s) -> n to if (line != null) stale[n] ?: s else s }
        // Then it takes ours for that, and with a call on the other SIM as well it cannot find out.
        if (line?.slot?.let { line.stale[it] == slots[it] } == true && calls.any { it.ours && it.look > 0 } && calls.any { beside(it) && !it.unanswered })
            blur("ours looks like the one that telephony had lost")
        rings.look(slots, calls.filter { it.unanswered && !it.app }.associate { it.slot to it.shown }, line)
        val late = line != null && world.time - line.dialedAt >= Line.LATE_MS && calls.any { !it.app && it.state != INCOMING }
        val seen = rings.own(PhoneState.of(slots, line, late)!!, line)
        return seen.copy(app = seen.rings && appInFront || calls.any { it.app && it.state in setOf(ACTIVE, DISCONNECTING) }).also {
            if (aside) return it
            if (it != shown) tell("look: $it")
            shown = it
            if (it.foreground != 0 && it.background != 0 || calls.any { c -> !c.ours && beside(c) && c.state != WAITING && !c.unanswered }) secondSeen = true
        }
    }

    override fun dial(number: String, sim: Card?): Dial {
        count("dialled")
        if (sim?.slot != slot) mistake = "dialled from the wrong SIM"
        if (calls.any { !it.app || it.state != INCOMING }) mistake = "dialled into another call"
        val outcome = when (random.nextInt(20)) { 0 -> Dial.REFUSED; 1 -> Dial.UNCLEAR; else -> Dial.SENT }
        if (outcome != Dial.REFUSED && random.nextInt(20) != 0) {
            val up = world.time + random.nextLong(100, if (outcome == Dial.SENT) 25_000 else 60_000)
            showsUpAt = up
            madeAt = if (outcome == Dial.SENT) minOf(up, world.time + random.nextLong(50, 1_500)) else up
        }
        return outcome
    }

    override fun pressEnd(): Boolean {
        pressing = true
        if (!healthy && random.nextBoolean()) {
            failedAt = world.time
            return false.also { tell("key: did not get through") }
        }
        // Telecom knows of a call that waits for ours to go on hold, telephony does not. Then the key ends that attempt first.
        if (two) calls.firstOrNull { it.state == WAITING && it.then == null && !it.ours }?.let {
            count("their attempt ended")
            tell("key: ended an attempt to dial")
            drop(it)
            return true
        }
        // The order of Telecom: the call in the foreground, else one that rings, else one on hold.
        val target = listOf(setOf(ACTIVE, DIALING, ALERTING, HIDDEN), setOf(DISCONNECTING), setOf(INCOMING), setOf(HOLDING))
            .firstNotNullOfOrNull { s -> calls.filter { it.state in s && world.time >= it.telecomAt }.minWithOrNull(compareBy({ it.behind }, { it.telecomAt })) } ?: return true
        // Something is where it cannot see: telephony or the call log could not be read, or another app rings, which does not show during
        // a call, or has a call on hold, and Telecom has not heard yet of the one that telephony shows.
        val hidden = unread && news > 0 || unlogged || target.app && (target.state == INCOMING || calls.any { world.time < it.telecomAt })
        val declined = target.unanswered && offered?.unwanted == true && meant(target)
        if (!target.ours && !declined) if (news > 1 || hidden) blur("pressed blind") else mistake = "hung up a stranger"
        if (declined) count("declined")
        // Now and then the key does nothing. If a stranger is around, that looks as if they had been answered.
        lost = calls.none { !it.ours && it !== target } && random.nextInt(10) == 0
        if (!lost) hangUp(target)
        tell("key: " + if (lost) "did nothing" else if (target.ours) "ended ours" else if (declined) "declined" else "ENDED A STRANGER'S")
        return true
    }
}

/**
 * A bad day: connections drop, telephony fails, whoever is on the other side hangs up at any time. One call is dialled from here, or
 * if [calling], any number come in, and the server has them answered and declined.
 */
private class Run(val seed: Int, two: Boolean, val calling: Boolean) {
    val random = Random(seed)
    private val lost = listOf(Slot(ACTIVE), Slot(0, HOLDING), Slot(ACTIVE, HOLDING), Slot(DISCONNECTING))
    lateinit var phone: LivePhone
    private val left = if (seed % 8 == 0 && !calling) lost[seed / 8 % 4] else null
    val w = World(phoneOf = {
        LivePhone(it, random, two, left, blindMs = if (left != null) seed / 32 % 4 * 8_000L else 0, calling).also { p -> phone = p }
    })
    private var offering = false

    init {
        w.inCall = { calling && phone.inCall }
        if (!calling) {
            w.start(sim = if (two) 2 + phone.slot else null)
            repeat(random.nextInt(1, 40)) { step(chaos = true) }
            w.limits.rtcUp()
        }
        repeat(random.nextInt(1, if (calling) 600 else 1_200)) { step(chaos = true) }
    }

    fun step(chaos: Boolean) {
        w.time += World.TICK_MS
        phone.live(strangersMayCall = chaos)
        if (chaos) when (random.nextInt(1_000)) {
            0, 1 -> w.limits.rtcDown()
            in 2..40 -> w.limits.rtcUp()
            41, 42 -> { w.limits.socketDown(); w.online = false }
            in 43..60 -> { w.limits.socketUp(); w.online = true; phone.aside = true; w.bridge.connected(); phone.aside = false }
            61, 62 -> phone.healthy = !phone.healthy
            63 -> if (!calling) w.hangUp()
            64 -> if (random.nextInt(3) == 0) w.limits.rtcFailed()
            in 65..84 -> server { w.receive("call.answer", "callId" to it) }
            in 85..87 -> server { w.receive("call.silence", "callId" to it) }
            in 88..91 -> server { if (w.bridge.offering) phone.unwanted(); w.hangUp(it) }
            92, 93 -> server { phone.givenBack(); w.hangUp(it, "client_lost") }
            in 94..113 -> server { w.receive("rtc.offer", "callId" to it, "sdp" to "S") }
        }
        offering = offering && w.bridge.offering
        w.live()
        if (w.bridge.offering && !offering) phone.offered()
        offering = w.bridge.offering
        if (calling) w.bridge.keepSilent()      // it comes undone while the call log is read, and Android says so
        judge()
        if (phone.strangerOnLine && w.media.open) wrong("let a stranger hear the caller")
        if (w.media.silent != (w.limits.line != null && w.media.restores == 0)) wrong("the phone was ${if (w.media.silent) "silent" else "heard"}")
        if (w.limits.line == null && phone.oursAlive) wrong("nobody looks after its call")
        if (phone.unheard(offering)) wrong("the owner has not heard of a call")
    }

    /** About the last call that it has heard of. */
    private fun server(does: (String) -> Unit) {
        if (w.online) w.sentOf("call.incoming").lastOrNull()?.let { does(it.getString("callId")) }
    }

    fun judge() { phone.mistake?.let(::wrong) }
    fun wrong(what: String) {
        if (phone.blurred == null) fail("seed $seed: $what\n" + (phone.story + "events: ${w.events.takeLast(12)}").joinToString("\n"))
    }
}

class SimulationTest {
    private val seeds = System.getenv("SEEDS")?.toInt() ?: 20_000
    private val counts = sortedMapOf<String, Int>()
    private val blurred = sortedMapOf<String, Int>()

    @Before fun quiet() { Log.out = PrintStream(OutputStream.nullOutputStream()) }
    @After fun loud() { Log.out = System.out }

    /** Each seed is a world of its own, so they can run side by side. */
    private fun forEachSeed(test: (Int) -> Unit) {
        val failed = ConcurrentSkipListMap<Int, Throwable>()
        IntStream.rangeClosed(1, seeds).parallel().forEach { seed -> try { test(seed) } catch (e: Throwable) { failed[seed] = e } }
        failed.values.firstOrNull()?.let {
            println("failed: ${failed.keys}")
            throw it
        }
    }

    @Synchronized private fun count(run: Run) {
        run.phone.blurred?.let { blurred.merge(it, 1, Int::plus) } ?: run.phone.counts.forEach { (what, n) -> counts.merge(what, n, Int::plus) }
        if ("answered" in run.w.events) counts.merge("talked", 1, Int::plus)
        if (run.calling) for (end in run.w.sentOf("call.state").filter { it.has("reason") }.map { it.getString("callId") to it.getString("reason") }.toSet())
            counts.merge("ended/${end.second}", 1, Int::plus)
    }

    private fun checkCounts(two: Boolean, calling: Boolean) {
        println("$counts, not judged ${blurred.values.sum()}: $blurred")
        val least = if (calling) mapOf(
            "offered" to 15_000, "talked" to 4_000, "call key" to 400, "gave up while it was answered" to 600, "declined" to 1_400,
            "declined at the phone" to 3_000, "answered" to 400, "third caller" to 80, "dialled by hand" to 100, "dialled by hand right after" to 20,
            "changed over to ours" to 80, "changed over" to 400, "taken back by hand" to 5, "came back by itself" to 80, "ended on hold" to 300,
            "ended/missed" to 4_000, "ended/taken" to 2_000, "ended/rejected" to 2_000, "ended/local_hangup" to 1_500, "ended/remote_hangup" to 1_000,
            "ended/client_lost" to 2_000, "ended/phone_lost" to 25, "ended/rtc_failed" to 200, "ended/error" to 25, "ended/phone_busy" to 5,
        ) + if (two) mapOf("rejected by Telecom" to 1_000, "answered beside" to 200, "dialled beside" to 100) else emptyMap()
        else if (two) mapOf(
            "talked" to 3_000, "answered beside" to 200, "dialled beside" to 200, "dialled beside right after" to 20, "ours came second" to 80,
            "rejected by Telecom" to 400, "hold refused beside" to 50, "cancelled at once beside" to 10, "changed over to ours beside" to 40,
            "changed over beside" to 20, "resume refused" to 5, "both on hold" to 3, "third caller instead of ours" to 25,
        ) else mapOf(
            "dialled" to 15_000, "talked" to 3_000, "answered" to 800, "answered in an app" to 200, "dialled by hand" to 300,
            "dialled by hand right after" to 3, "came back by itself" to 20, "taken back by hand" to 1, "changed over to ours" to 60,
            "changed over" to 40, "third caller instead of ours" to 25, "third caller" to 10, "ended on hold" to 100, "hold refused" to 30,
            "hold refused over 2G" to 10, "cancelled at once" to 30,
        )
        for ((what, n) in least) assertTrue("the simulation has to get somewhere, $what: $counts", (counts[what] ?: 0) >= n)
        assertTrue("not judged: $blurred", blurred.values.sum() < seeds / if (calling) 10 else 25)
    }

    @Test fun `never leaves its own call running and never touches another`() = endsByItself(two = false)
    @Test fun `nor with two SIMs`() = endsByItself(two = true)

    private fun endsByItself(two: Boolean) {
        forEachSeed { seed ->
            val run = Run(seed, two, calling = false)
            val phone = run.phone
            val w = run.w
            // The page is gone for good. From here on everything has to end by itself.
            phone.healthy = true
            w.limits.rtcDown()
            var patience = 20_000
            while (phone.strangers && patience-- > 0) run.step(chaos = false)
            repeat(400) { run.step(chaos = false) }
            count(run)
            if (phone.blurred != null) return@forEachSeed
            if (phone.oursAlive) run.wrong("a call was left running")
            assertFalse("seed $seed: still busy", w.limits.running || w.limits.line != null || w.ticking)
            assertEquals("seed $seed", 1, w.events.count { it == "restore" })
            assertEquals("seed $seed", "guard done", w.events.last())
            assertTrue("seed $seed: ${w.states()}", w.states().dropWhile { !it.startsWith("ended/") }.all { it.startsWith("ended/") })

            w.limits.socketUp(); w.online = true; w.sent.clear(); w.bridge.connected()
            assertTrue("seed $seed: the server was never told", w.states().single().startsWith("ended/"))
        }
        checkCounts(two, calling = false)
    }

    @Test fun `answers for the owner, and nobody is left on the line`() = answers(two = false)
    @Test fun `and on both SIMs`() = answers(two = true)

    private fun answers(two: Boolean) {
        forEachSeed { seed ->
            val run = Run(seed, two, calling = true)
            val phone = run.phone
            val w = run.w
            phone.healthy = true
            w.limits.rtcDown()
            var patience = 20_000
            while (phone.strangers && patience-- > 0) run.step(chaos = false)
            repeat(400) { run.step(chaos = false) }
            count(run)
            if (phone.blurred != null) return@forEachSeed
            if (phone.oursAlive) run.wrong("a call was left running")
            assertFalse("seed $seed: still busy", w.limits.running || w.limits.line != null || w.ticking || w.bridge.offering)
            assertEquals("seed $seed", w.events.count { it == "close" }, w.events.count { it == "restore" })

            w.limits.socketUp(); w.online = true; w.bridge.connected()
            val ids = w.sentOf("call.incoming").map { it.getString("callId") }.distinct()
            val missed = w.sentOf("call.missed").map { it.getString("callId") }.toSet()
            for (id in ids) {
                assertTrue("seed $seed: ${w.states(id)}", w.states(id).dropWhile { it == "active" }.all { it.startsWith("ended/") })
                // An end that got lost with the connection is only repeated for the last one, a missed call for all.
                if (w.states(id).isNotEmpty()) assertEquals("seed $seed: $id", "ended/missed" in w.states(id), id in missed)
            }
            if (ids.isNotEmpty()) assertTrue("seed $seed: the server was never told", w.states(ids.last()).last().startsWith("ended/"))
        }
        checkCounts(two, calling = true)
    }

    @Test fun `the guard does as well when the daemon is killed`() = guarded(two = false, calling = false)
    @Test fun `and with two SIMs`() = guarded(two = true, calling = false)
    @Test fun `and with calls that have come in`() = guarded(two = false, calling = true)
    @Test fun `and with those on both SIMs`() = guarded(two = true, calling = true)

    private fun guarded(two: Boolean, calling: Boolean) {
        val restored = AtomicInteger()
        forEachSeed { seed ->
            val run = Run(seed, two, calling)
            val phone = run.phone
            phone.watchAnew()
            // Those about the last call.
            val all = run.w.events.filter { it.startsWith("guard ") }
            val notes = all.drop(all.dropLast(1).lastIndexOf("guard done") + 1).joinToString("") { it.removePrefix("guard ") + "\n" }
            val left = Leftover.read(notes.reader().buffered())
            if (left != null) NO_JOURNAL.settle(left, phone, 3 * 3600_000L, { run.w.time }, {
                run.w.time += it
                phone.live(strangersMayCall = true)
                run.judge()
            }) { _, _ -> restored.incrementAndGet() }
            run.judge()
            count(run)
            if (phone.oursAlive) run.wrong("a call was left running")
        }
        checkCounts(two, calling)
        assertTrue("the guard rarely had anything to do: $restored", restored.get() > 2_000)
    }
}
