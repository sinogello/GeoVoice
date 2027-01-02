package dev.smsrelay

import dev.smsrelay.share.Order
import dev.smsrelay.share.Report
import dev.smsrelay.share.ShareState
import dev.smsrelay.share.ShareState.FAILED
import dev.smsrelay.share.ShareState.IDLE
import dev.smsrelay.share.ShareState.READY
import dev.smsrelay.share.ShareState.STARTING
import dev.smsrelay.share.ShareTrouble
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SharingTest {
    /** The disk. It outlasts the process. */
    private class Kept : Sharing.Kept {
        override var server: Pairing? = Pairing("https://203.0.113.10", "device.secret")
        override var sharing = true
        override var shareRoaming = false
        override var shareOpened = 0L
        override var shareTold = 0L
        override var shareOffered: Boolean? = null
        override var shareUsed = Sharing.Used("", 0)
    }

    /** The process `:share`, for as long as it is held. It does nothing by itself. */
    private class Share(private val reported: (Sharing.Link, Report) -> Unit, private val gone: (Sharing.Link) -> Unit) : Sharing.Link {
        val orders = ArrayList<Order>()
        var end: String? = null

        override fun order(order: Order) { orders += order }
        override fun close() { end = "closed" }
        override fun kill() { end = "killed" }

        /** About the last order, if nothing else is said. */
        fun says(
            state: ShareState, why: ShareTrouble? = null, open: Long = orders.last().open,
            address: String = "", sim: Int = -1, used: Long = 0, busy: Int = 0,
        ) = reported(this, Report(open, state, why, address, sim, used, busy))
        fun dies() = gone(this)
    }

    /** A phone with its own clock. */
    private class Phone : Sharing.Phone {
        val shares = ArrayList<Share>()
        val share get() = shares.last()
        val announced = ArrayList<Pair<String, String>>()
        var starts = true // whether Android lets `:share` start
        var awakeUntil = 0L
        val awake get() = time < awakeUntil
        var tells = 0
        var shows = 0
        var day = "2027-01-01"
        var sim = 2
        var time = 1_000_000L
        var onTell: () -> Unit = {}
        var onAnnounce: () -> Unit = {}
        private val later = ArrayList<Pair<Long, () -> Unit>>()

        override fun now() = time
        override fun today() = day
        override fun sim() = sim
        override fun bind(reported: (Sharing.Link, Report) -> Unit, gone: (Sharing.Link) -> Unit) =
            if (starts) Share(reported, gone).also { shares += it } else null
        override fun stayAwake(ms: Long) { awakeUntil = time + ms }
        override fun later(ms: Long, block: () -> Unit) { later += time + ms to block }
        override fun tellServer() {
            tells++
            onTell()
        }
        override fun show() { shows++ }
        override fun announce(id: Long, title: String, text: String) {
            onAnnounce()
            announced += title to text
        }

        /** Lets time pass, and does what has been put off until then. */
        fun pass(ms: Long = 0) {
            val end = time + ms
            while (true) {
                val next = later.filter { it.first <= end }.minByOrNull { it.first } ?: break
                later -= next
                time = maxOf(time, next.first)
                next.second()
            }
            time = end
        }
    }

    private val kept = Kept()
    private val phone = Phone()
    private var sharing = process()

    /** A new one on the same disk stands for the process after it was killed. */
    private fun process() = Sharing(kept, phone).apply { serviceRuns(true) }

    private fun number(open: Long) {
        sharing.take(ShareWish(open, "key$open"))
        phone.pass()
    }

    /** With [open] sharing has been started, and somebody can use it. */
    private fun ready(open: Long = 5): Share {
        number(open)
        phone.share.says(READY, address = "198.51.100.7", sim = 2)
        phone.tells = 0
        return phone.share
    }

    private fun said(name: String): Any = sharing.json().get(name)
    private fun assertSays(state: String, why: Any = JSONObject.NULL) = assertEquals(state to why, said("state") to said("why"))

    @Test fun `what the server hears`() {
        fun assertHears(vararg values: Any) =
            assertEquals(listOf("on", "roaming", "state", "why", "opened", "told", "address", "sim").zip(values).toMap() + ("udp" to true), sharing.json().asMap())
        val none = JSONObject.NULL
        assertHears(true, false, "idle", none, 0L, 0L, "", 2)
        kept.shareRoaming = true
        kept.shareTold = 7
        ready()
        assertHears(true, true, "ready", none, 5L, 7L, "198.51.100.7", 2)
        phone.share.says(READY, sim = 5)
        assertEquals("for a while Android can take another one than the owner has chosen", 5, said("sim"))
        phone.share.says(FAILED, ShareTrouble.NO_SIGNAL, address = "198.51.100.9", sim = 5)
        assertHears(true, true, "failed", "no_signal", 5L, 7L, "", 2)
        phone.sim = 5
        assertHears(true, true, "failed", "no_signal", 5L, 7L, "198.51.100.9", 5)
        phone.share.says(IDLE, address = "198.51.100.9", sim = 5)
        assertEquals("198.51.100.9", said("address"))
        phone.sim = 2
        assertEquals("the address of one SIM never goes with another one", "", said("address"))
        phone.sim = -1 // there is none for mobile data
        assertEquals(none, said("sim"))
        kept.sharing = false
        assertEquals(false, said("on"))
    }

    @Test fun `a number is noted, then the server hears of it, and only then it begins`() {
        phone.onTell = {
            assertEquals(5L, kept.shareOpened)
            assertEquals(5L, said("opened"))
            assertSays("starting")
            assertTrue("the phone must not fall asleep before `:share` is there", phone.awake)
            assertEquals(0, phone.shares.size)
        }
        sharing.take(ShareWish(5, "key5"))
        assertEquals(1, phone.tells)
        assertEquals("the loop has not done that itself", 0, phone.shares.size)
        phone.onTell = {}
        phone.pass()
        assertEquals(listOf(Order("https://203.0.113.10", "key5", 5, 0, null, mobile = false, roaming = false)), phone.share.orders)
        assertEquals("once is enough", 1, phone.tells)
        phone.share.says(STARTING)
        assertEquals(1, phone.tells)
        phone.share.says(READY)
        assertEquals(2, phone.tells)
        assertSays("ready")
        assertFalse(phone.awake)
    }

    @Test fun `a number that is not higher is ignored, also when the process has been restarted`() {
        ready(5)
        for (open in listOf(5L, 4, 0, -1)) number(open)
        sharing = process()
        assertSays("idle")
        assertEquals(5L, said("opened"))
        for (open in listOf(5L, 4)) number(open)
        assertEquals(0, phone.tells)
        assertEquals(1, phone.shares.sumOf { it.orders.size })
        number(6)
        assertEquals(6L, phone.share.orders.last().open)
    }

    @Test fun `a new number while it is ready begins anew`() {
        val share = ready(5)
        sharing.networkChanged(null, mobile = true)
        number(6)
        assertSays("starting")
        assertEquals(1, phone.tells)
        assertSame(share, phone.share)
        assertEquals(Order("https://203.0.113.10", "key6", 6, 0, null, mobile = true, roaming = false), share.orders.last())
        share.says(READY, open = 5)
        share.says(IDLE, open = 5)
        assertSays("starting")
        assertNull("what it says about the last number is out of date", share.end)
        share.says(READY)
        assertSays("ready")
    }

    @Test fun `the server hears at once of another state, and of nothing else`() {
        val share = ready()
        repeat(100) { share.says(READY, address = "198.51.100.$it", sim = it % 2, used = 1_000_000, busy = it % 3) }
        sharing.networkChanged(null, mobile = true)
        phone.pass(60_000)
        assertEquals(0, phone.tells)
        assertEquals("but it does with the next request", "198.51.100.99", said("address"))
        for ((i, trouble) in listOf(ShareTrouble.NO_SERVER, ShareTrouble.BLOCKED).withIndex()) {
            share.says(FAILED, trouble)
            assertSays("failed", trouble.word)
            assertEquals("$i", 1, phone.tells)
        }
        share.says(READY)
        assertEquals(2, phone.tells)
    }

    @Test fun `if it hangs while it starts it is ended after 12 seconds`() {
        number(5)
        phone.pass(11_999)
        assertSays("starting")
        assertTrue(phone.awake)
        phone.tells = 0
        phone.pass(1)
        assertEquals("killed", phone.share.end)
        assertSays("failed", "crashed")
        assertEquals(1, phone.tells)
        assertEquals(phone.time + 120_000, phone.awakeUntil) // see below
        phone.share.says(READY)
        assertSays("failed", "crashed")
    }

    @Test fun `the 12 seconds count for each number anew, and not again for another network`() {
        number(5)
        phone.pass(10_000)
        number(6)
        phone.pass(8_000)
        assertSays("starting")
        sharing.networkChanged(null, mobile = true)
        sharing.setRoaming(true)
        phone.pass(3_999)
        assertSays("starting")
        phone.pass(1)
        assertSays("failed", "crashed")
    }

    @Test fun `if it takes long to get there, it still has the time to say what is wrong`() {
        number(5)
        phone.pass(11_000)
        phone.share.says(STARTING)
        phone.pass(9_000)
        assertSays("starting")
        assertTrue(phone.awake)
        phone.share.says(FAILED, ShareTrouble.NO_SIGNAL)
        phone.pass(60_000)
        assertSays("failed", "no_signal")
        assertNull(phone.share.end)
    }

    @Test fun `it gets the 12 seconds once more with its first word, and not with each`() {
        for (open in 5L..6L) {
            number(open)
            phone.pass(11_000)
            phone.share.says(STARTING)
            phone.pass(11_000)
            phone.share.says(STARTING, busy = 1)
            phone.pass(999)
            assertSays("starting")
            if (open == 5L) phone.share.says(READY)
        }
        phone.pass(1)
        assertSays("failed", "crashed")
        assertEquals("killed", phone.share.end)
    }

    @Test fun `once it is ready, or not wanted any more, the 12 seconds do not count`() {
        ready(5).says(FAILED, ShareTrouble.NO_MOBILE)
        phone.pass(60_000)
        assertSays("failed", "no_mobile")
        assertNull(phone.share.end)
        phone.share.says(STARTING) // it may begin again by itself
        phone.pass(11_999)
        assertSays("starting")
        sharing.switchOff()
        phone.pass(60_000)
        assertSays("idle")
        assertEquals("closed", phone.share.end)
    }

    @Test fun `if it crashes, numbers are only noted for two minutes`() {
        ready(5).dies()
        assertSays("failed", "crashed")
        assertEquals(1, phone.tells)
        phone.pass(119_999)
        number(6)
        assertSays("failed", "crashed")
        assertEquals(6L, kept.shareOpened)
        assertEquals("it has to hear that the number is done with", 2, phone.tells)
        assertEquals(1, phone.shares.size)
        phone.pass(1)
        number(7)
        assertSays("starting")
        assertEquals(2, phone.shares.size)
        assertEquals(listOf(7L), phone.share.orders.map { it.open })
    }

    @Test fun `after a crash it is idle again when nobody has come for five minutes`() {
        ready(5).dies()
        phone.pass(299_999)
        assertSays("failed", "crashed")
        phone.pass(1)
        assertSays("idle")
        assertEquals(2, phone.tells)

        ready(6).dies()
        phone.pass(100_000)
        number(7)
        phone.pass(299_999)
        assertSays("failed", "crashed")
        phone.pass(1)
        assertSays("idle")

        ready(8).says(FAILED, ShareTrouble.NO_SIGNAL)
        phone.share.dies() // for the server that is no other state
        phone.pass(300_000)
        assertSays("idle")

        ready(9).dies()
        phone.pass(150_000)
        ready(10)
        phone.pass(600_000)
        assertSays("ready")
    }

    @Test fun `the two minutes after a crash count while the phone is awake, so it stays awake for them`() {
        ready(5).dies()
        assertEquals(phone.time + 120_000, phone.awakeUntil)
        phone.pass(50_000)
        number(6)
        assertEquals("only noted, and no longer for that", phone.time + 70_000, phone.awakeUntil)
        phone.pass(70_000)
        assertFalse(phone.awake)
        ready(7).dies()
        sharing.switchOff()
        assertFalse(phone.awake)
    }

    @Test fun `a phone that sleeps after a crash is idle again as well`() {
        ready(5).dies()
        phone.time += 299_999 // asleep: what has been put off does not come
        sharing.take(ShareWish())
        assertSays("failed", "crashed")
        phone.time++
        sharing.take(ShareWish())
        assertSays("idle")
        phone.pass(300_000)
        assertEquals("and that is said once", 2, phone.tells)

        // Another trouble is not over because a crash was long ago.
        ready(6).says(FAILED, ShareTrouble.NO_SIGNAL)
        sharing.take(ShareWish())
        assertSays("failed", "no_signal")
    }

    @Test fun `if Android does not start it, that is as if it had crashed`() {
        phone.starts = false
        number(5)
        assertSays("failed", "crashed")
        assertEquals(phone.time + 120_000, phone.awakeUntil)
        phone.starts = true
        phone.pass(60_000)
        number(6)
        assertEquals(0, phone.shares.size)
        phone.pass(60_000)
        number(7)
        assertSays("starting")
    }

    @Test fun `when it is idle it is let go, and the next number starts it again`() {
        val first = ready(5)
        first.says(IDLE)
        assertSays("idle")
        assertEquals("closed", first.end)
        assertEquals(1, phone.tells)
        first.dies()
        first.says(READY)
        assertSays("idle")
        number(6)
        assertEquals(2, phone.shares.size)
        assertSays("starting")
        phone.share.says(FAILED, ShareTrouble.NO_SIGNAL)
        phone.share.says(IDLE)
        assertSays("idle")
        assertEquals("closed", phone.share.end)
    }

    @Test fun `idle while sites are still in use, it is held until they are closed`() {
        val share = ready()
        share.says(READY, busy = 2)
        share.says(IDLE, busy = 2) // the server has been restarted, and does not know the number any more
        assertSays("idle")
        assertNull(share.end)
        number(6)
        assertSame("the next number goes to the same one", share, phone.share)
        share.says(IDLE, busy = 1)
        phone.tells = 0
        share.says(IDLE, busy = 0)
        assertEquals("closed", share.end)
        assertEquals(0, phone.tells)
    }

    @Test fun `each change of the way to the server is counted from the number on`() {
        for (i in 1..3) sharing.networkChanged(null, mobile = i % 2 == 1)
        number(5)
        fun counts() = phone.share.orders.map { Triple(it.open, it.count, it.mobile) }
        assertEquals(listOf(Triple(5L, 0, true)), counts())
        sharing.networkChanged(null, mobile = true)
        assertEquals("that is none", 1, counts().size)
        sharing.networkChanged(null, mobile = false)
        phone.share.says(READY)
        sharing.networkChanged(null, mobile = true)
        assertEquals(listOf(Triple(5L, 1, false), Triple(5L, 2, true)), counts().drop(1))
        assertEquals("key5", phone.share.orders.last().key)
        number(6)
        assertEquals(Triple(6L, 0, true), counts().last())
    }

    @Test fun `also while it roams, or not`() {
        sharing.setRoaming(true)
        assertEquals("the server hears of it at once", 1, phone.tells)
        assertEquals(true, said("roaming"))
        val share = ready()
        assertTrue(share.orders.last().roaming)
        sharing.setRoaming(false)
        assertEquals(listOf(5L to 0, 5L to 0), share.orders.map { it.open to it.count })
        assertFalse(share.orders.last().roaming)
        assertFalse(kept.shareRoaming)
    }

    @Test fun `switched off, everything ends at once and nothing begins`() {
        val share = ready()
        share.says(READY, busy = 1)
        phone.onTell = { assertEquals(listOf<Any>(false, "idle"), listOf(said("on"), said("state"))) }
        sharing.switchOff()
        assertEquals("closed", share.end)
        assertEquals(1, phone.tells)
        assertEquals("the notification does not wait", 1, phone.shows)
        assertNull(sharing.notice)
        assertFalse(kept.sharing)
        number(6)
        sharing.networkChanged(null, mobile = true)
        share.says(READY, busy = 1)
        assertEquals(1, phone.shares.size)
        assertEquals("else it would be lost for when it is on again", 5L, kept.shareOpened)
        phone.onTell = {}
        sharing.switchOn()
        number(6)
        assertSays("starting")
    }

    @Test fun `switched off right after the number, it does not begin`() {
        sharing.take(ShareWish(5, "key5"))
        sharing.switchOff()
        phone.pass(600_000)
        assertEquals(0, phone.shares.size)
        assertSays("idle")
        assertFalse(phone.awake)
    }

    @Test fun `without the service it ends, and a number waits for it`() {
        sharing.networkChanged(null, mobile = true)
        val share = ready()
        sharing.serviceRuns(false)
        assertEquals("closed", share.end)
        assertEquals("that would start the service again", 0, phone.tells)
        number(6)
        assertEquals(5L, kept.shareOpened)
        sharing.serviceRuns(true)
        number(6)
        assertSays("starting")
        assertFalse("nobody has looked after the network in the meantime", phone.share.orders.last().mobile)
    }

    @Test fun `the server is at another address`() {
        val share = ready()
        kept.server = Pairing("https://example.com", "device.secret")
        sharing.letGo()
        assertEquals("closed", share.end)
        assertSays("idle")
        assertTrue(kept.sharing)
        number(6)
        assertEquals("https://example.com", phone.share.orders.last().address)
    }

    @Test fun `another server knows nothing of this one, and has to be allowed anew`() {
        val share = ready()
        sharing.take(ShareWish(added = listOf(Client(9, "MacBook"))))
        sharing.forget()
        assertEquals("closed", share.end)
        assertEquals(listOf(false, 0L, 0L, null), listOf(kept.sharing, kept.shareOpened, kept.shareTold, kept.shareOffered))
        assertEquals(listOf<Any>(false, "idle", 0L, 0L, ""), listOf("on", "state", "opened", "told", "address").map(::said))
        sharing.switchOn()
        number(3)
        assertEquals("its numbers may be lower", listOf(3L), phone.share.orders.map { it.open })
    }

    @Test fun `whether the server offers it`() {
        assertNull(kept.shareOffered)
        sharing.take(null)
        assertEquals(false, kept.shareOffered)
        sharing.take(ShareWish())
        assertEquals(true, kept.shareOffered)
        assertEquals(0, phone.tells)
        assertEquals(0, phone.shares.size)
    }

    @Test fun `the owner is told of each new device once`() {
        phone.onAnnounce = { assertTrue("noted before it is shown", kept.shareTold > 0) }
        sharing.take(ShareWish(added = listOf(Client(7, "MacBook"))))
        sharing.take(ShareWish(added = listOf(Client(7, "MacBook"))))
        val (title, text) = phone.announced.single()
        assertEquals("新加了一台设备：MacBook", title)
        assertTrue(text, "不是你加的话" in text && "「共享流量」" in text)
        assertEquals(7L, said("told"))
        assertEquals("the next request goes out by itself", 0, phone.tells)
        sharing = process()
        sharing.take(ShareWish(added = listOf(Client(9, ""), Client(7, "MacBook"), Client(8, "iPad"), Client(0, "nonsense"))))
        assertEquals(listOf("新加了 2 台设备：没有名字、iPad"), phone.announced.drop(1).map { it.first })
        assertEquals(9L, kept.shareTold)
    }

    @Test fun `a notification that cannot be shown does not come again and again`() {
        phone.onAnnounce = { throw SecurityException() }
        assertThrows(SecurityException::class.java) { sharing.take(ShareWish(5, "key5", listOf(Client(7, "MacBook")))) }
        assertEquals(7L, said("told"))
        phone.pass()
        assertEquals("and the number that came with it counts", listOf(5L), phone.share.orders.map { it.open })
    }

    @Test fun `how much has gone through today`() {
        val share = ready()
        share.says(READY, used = 300_000_000, busy = 1)
        share.says(FAILED, ShareTrouble.NO_SERVER, open = 4, used = 20_000_000)
        assertEquals("what is out of date counts all the same", 320_000_000L, sharing.today)
        assertSays("ready")
        share.says(READY, used = -5)
        share.says(IDLE)
        share.says(IDLE, used = 1_000_000)
        assertEquals("also what comes after it was let go", 321_000_000L, sharing.today)
        phone.pass(10_000)
        sharing = process()
        assertEquals(321_000_000L, sharing.today)
        phone.day = "2027-01-02"
        assertEquals(0L, sharing.today)
        ready(6).says(READY, used = 5)
        assertEquals(5L, sharing.today)
    }

    @Test fun `the notification says so while sites are open`() {
        assertNull(sharing.notice)
        val share = ready()
        phone.pass(10_000)
        phone.shows = 0
        assertNull("nobody is there yet", sharing.notice)
        share.says(READY, busy = 1)
        phone.pass()
        assertEquals("at once", 1, phone.shows)
        assertEquals("正在共享流量，今天不到 1 MB", sharing.notice)
        repeat(60) {
            phone.pass(1_000)
            share.says(READY, used = 5_400_000, busy = 1 + it % 3)
        }
        assertEquals("正在共享流量，今天 324 MB", sharing.notice)
        assertTrue("${phone.shows} times in a minute", phone.shows in 10..13)
        phone.pass(10_000)
        phone.shows = 0
        share.says(READY)
        phone.pass(60_000)
        assertNull(sharing.notice)
        assertEquals(1, phone.shows)
    }

    @Test fun `the notification does not go on when it has crashed`() {
        ready().run { says(READY, busy = 1); dies() }
        assertNull(sharing.notice)
        phone.pass(10_000)
        assertTrue(phone.shows > 0)
    }

    @Test fun `how much is rounded down`() {
        val sizes = listOf(
            0L to "今天不到 1 MB", 999_999L to "今天不到 1 MB", 1_000_000L to "今天 1 MB", 999_999_999L to "今天 999 MB",
            1_000_000_000L to "今天 1.0 GB", 1_999_999_999L to "今天 1.9 GB", 12_345_678_901L to "今天 12.3 GB",
        )
        for ((bytes, text) in sizes) assertEquals("正在共享流量，$text", Sharing.inUse(bytes))
    }

    @Test fun `failed without a reason is a crash, and a reason without that is none`() {
        ready().says(FAILED)
        assertSays("failed", "crashed")
        phone.share.says(READY, ShareTrouble.VPN)
        assertSays("ready")
    }
}
