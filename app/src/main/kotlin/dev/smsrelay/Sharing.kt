package dev.smsrelay

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Network
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.telephony.SubscriptionManager
import dev.smsrelay.share.IShare
import dev.smsrelay.share.IShareListener
import dev.smsrelay.share.Order
import dev.smsrelay.share.Report
import dev.smsrelay.share.ShareState
import dev.smsrelay.share.ShareTrouble
import org.json.JSONObject
import java.time.LocalDate

/**
 * Lets other devices of the owner go online through the mobile data of this phone, see "Sharing mobile data" in PROTOCOL.md. A process
 * of its own does the work, `:share`, so that nothing that goes wrong there can stop the SMS. This is the part of the main process: it
 * knows what the owner and the server want, has `:share` do it, and keeps what that has said last. It never waits for it.
 */
class Sharing(private val kept: Kept, private val phone: Phone) {

    /** What is on disk, see [Settings]. */
    interface Kept {
        val server: Pairing?

        /** The owner has switched it on. */
        var sharing: Boolean

        /** Also while the SIM roams. */
        var shareRoaming: Boolean

        /** The last number that was acted on. Else the same one would count again when this process has been restarted. */
        var shareOpened: Long

        /** The highest id of a client that the owner has been told of. */
        var shareTold: Long

        /** Whether the server offers it. Null: it has not answered yet. */
        var shareOffered: Boolean?
        var shareUsed: Used
    }

    /** So many bytes have gone through on that day. */
    data class Used(val day: String, val bytes: Long)

    interface Phone {
        /** Milliseconds, also while the phone sleeps. */
        fun now(): Long
        fun today(): String

        /** The subscription id of the SIM for mobile data. Below 0: there is none. */
        fun sim(): Int

        /** Starts `:share`, and from then on says what it reports and when it is gone. Null: Android does not start it. */
        fun bind(reported: (Link, Report) -> Unit, gone: (Link) -> Unit): Link?

        /** For so many milliseconds from now on. 0: not any more. */
        fun stayAwake(ms: Long)
        fun later(ms: Long, block: () -> Unit)

        /** Has the next request go out at once. */
        fun tellServer()

        /** What the notification of [SyncService] says is different now, or what the service runs for. */
        fun show()

        /** In a notification of its own. */
        fun announce(id: Long, title: String, text: String)
    }

    /** Leads to `:share`, and keeps it alive. */
    interface Link {
        /** Gets there as soon as `:share` is there. */
        fun order(order: Order)

        /** Has it close everything, and lets go of it. */
        fun close()

        /** The same for one that hangs. */
        fun kill()
    }

    private var runs = false // SyncService
    private var link: Link? = null
    private var key = "" // for the last number
    private var count = 0
    private var server: Network? = null
    private var mobile = false
    private var begun = 0L // the last number that `:share` has said something about
    private var crashedAt: Long? = null
    private var turn = 0 // what an earlier one has put off does not count any more
    private var refreshing = false
    private var refreshedAt = 0L
    @Volatile private var used = kept.shareUsed

    /** What `:share` has said last, or how things are without it. Its number is the last one that was acted on. */
    @Volatile var latest = Report(kept.shareOpened, ShareState.IDLE)
        private set

    /** Bytes. */
    val today: Long get() = used.let { if (it.day == phone.today()) it.bytes else 0 }

    /** For the notification of [SyncService]. Null: nobody is online through this phone. */
    val notice: String? get() = if (latest.busy > 0) inUse(today) else null

    // ---- what the owner does

    @Synchronized
    fun switchOn() {
        kept.sharing = true
        phone.show()
        phone.tellServer()
    }

    @Synchronized
    fun switchOff() {
        kept.sharing = false
        letGo()
        phone.tellServer()
    }

    @Synchronized
    fun setRoaming(on: Boolean) {
        kept.shareRoaming = on
        link?.order(order())
        phone.tellServer()
    }

    /** The phone belongs to another server now, or to none. For the next one the owner has to switch it on again. */
    @Synchronized
    fun forget() {
        switchOff()
        kept.shareOpened = 0
        kept.shareTold = 0
        kept.shareOffered = null
        latest = Report(0, ShareState.IDLE)
    }

    // ---- what the server hears and wants

    /** `phone.share` in PROTOCOL.md. */
    fun json(): JSONObject = latest.let {
        // Android can take another one for a while, and only `:share` knows that. But as soon as it is not at work, what it has said can be out of date.
        val sim = if (it.state == ShareState.READY && it.sim >= 0) it.sim else phone.sim()
        val address = if (it.sim == sim) it.address else "" // that was the one of the other SIM
        JSONObject().put("on", kept.sharing).put("roaming", kept.shareRoaming).put("state", it.state.word).put("why", it.why?.word ?: JSONObject.NULL)
            .put("opened", it.open).put("told", kept.shareTold).put("address", address).put("sim", if (sim >= 0) sim else JSONObject.NULL)
            .put("udp", true)
    }

    /** Null: it does not offer sharing. On the thread of the loop. */
    @Synchronized
    fun take(wish: ShareWish?) {
        if (kept.shareOffered != (wish != null)) kept.shareOffered = wish != null
        if (wish == null) return
        // What is put off waits for a phone that is awake. This one hears from the server every few minutes, even while it sleeps.
        if (link == null && latest.state == ShareState.FAILED && crashedAt?.let { phone.now() - it >= IDLE_MS } == true) settle(turn)
        if (wish.open > latest.open && kept.sharing && runs) begin(wish)
        val added = wish.added.filter { it.id > kept.shareTold }.ifEmpty { return }
        kept.shareTold = added.maxOf { it.id } // whether or not it can be shown: else the server would say it again with every answer
        val names = added.joinToString("、") { it.name.ifEmpty { "没有名字" } }
        phone.announce(kept.shareTold, "新加了${if (added.size == 1) "一" else " ${added.size} "}台设备：$names", ADDED)
    }

    private fun begin(wish: ShareWish) {
        kept.shareOpened = wish.open
        key = wish.key
        count = 0
        // If it crashed twice within a minute, Android would not start it again for a long time.
        if (crashedAt?.let { phone.now() - it < QUIET_MS } == true) return isGone(wish.open)
        say(latest.copy(open = wish.open, state = ShareState.STARTING, why = null))
        phone.later(0) { start(wish.open) }
    }

    // ---- what happens

    /** Only [SyncService] keeps this process, and `:share` with it. Without it a number is left for later: the server says it again. */
    @Synchronized
    fun serviceRuns(yes: Boolean) {
        runs = yes
        if (yes) return
        letGo()
        networkChanged(null, false) // it has looked after that as well
    }

    /** The best network that is no VPN, or null: that is the way to the server. [mobile]: it is mobile data too. */
    @Synchronized
    fun networkChanged(network: Network?, mobile: Boolean) {
        if (network == server && mobile == this.mobile) return
        server = network
        this.mobile = mobile
        count++
        link?.order(order())
    }

    /** What is open leads nowhere any more. The server hears of it when the app talks to it again. */
    @Synchronized
    fun letGo() {
        link?.close()
        link = null
        latest = latest.copy(state = ShareState.IDLE, why = null, busy = 0)
        phone.stayAwake(0)
        phone.show()
    }

    @Synchronized
    private fun start(open: Long) {
        if (latest.open != open || latest.state != ShareState.STARTING) return // switched off in the meantime
        link = link ?: phone.bind(::reported, ::gone) ?: return crashed()
        link?.order(order())
    }

    private fun order() = Order(kept.server?.address.orEmpty(), key, latest.open, count, server, mobile, kept.shareRoaming)

    @Synchronized
    private fun reported(from: Link, report: Report) {
        if (report.used > 0) {
            used = Used(phone.today(), today + report.used)
            refresh()
        }
        if (from !== link || report.open != latest.open) return
        if (report.open != begun) {
            begun = report.open
            if (report.state == ShareState.STARTING) giveTime() // it may have taken long to get there, and needs some of it to find out what is wrong
        }
        // If the server does not know the number any more it is idle while sites are still in use. They are not to be cut off.
        if (report.state == ShareState.IDLE && report.busy == 0) {
            from.close()
            link = null
        }
        say(report.copy(why = if (report.state == ShareState.FAILED) report.why ?: ShareTrouble.CRASHED else null))
    }

    @Synchronized
    private fun gone(which: Link) {
        if (which === link) crashed()
    }

    @Synchronized
    private fun hangs(turn: Int) {
        if (turn != this.turn || latest.state != ShareState.STARTING) return
        link?.kill()
        crashed()
    }

    private fun crashed() {
        link = null
        crashedAt = phone.now()
        isGone(latest.open)
    }

    /** Else `:share` itself says it when it is idle again. */
    private fun isGone(open: Long) {
        say(latest.copy(open = open, state = ShareState.FAILED, why = ShareTrouble.CRASHED, busy = 0))
        // Android counts those two minutes only while the phone is awake. After a second crash within them it would hold back the whole app, and the SMS with it.
        crashedAt?.let { phone.stayAwake(maxOf(0, it + QUIET_MS - phone.now())) }
        val mine = ++turn
        phone.later(IDLE_MS) { settle(mine) }
    }

    @Synchronized
    private fun settle(turn: Int) {
        if (turn == this.turn) say(latest.copy(state = ShareState.IDLE, why = null))
    }

    /** The server hears at once of another state, and of nothing else, above all not of data that flows: each time is a new connection. */
    private fun say(report: Report) {
        val before = latest
        latest = report
        if ((report.busy > 0) != (before.busy > 0)) refresh()
        if (report.state == before.state && report.open == before.open) return
        if (report.state == ShareState.STARTING) giveTime() else phone.stayAwake(0) // from then on `:share` sees to it itself
        phone.tellServer()
    }

    private fun giveTime() {
        phone.stayAwake(PATIENCE_MS + 5_000)
        val mine = ++turn
        phone.later(PATIENCE_MS) { hangs(mine) }
    }

    /** At once, but not more often than every few seconds. */
    private fun refresh() {
        if (refreshing) return
        refreshing = true
        phone.later(maxOf(0, refreshedAt + REFRESH_MS - phone.now())) { refreshed() }
    }

    @Synchronized
    private fun refreshed() {
        refreshing = false
        refreshedAt = phone.now()
        kept.shareUsed = used
        phone.show()
    }

    private class ThisPhone(private val context: Context) : Phone {
        private val main = Handler(context.mainLooper)
        private val awake = context.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "smsrelay:share").apply { setReferenceCounted(false) }

        override fun now() = SystemClock.elapsedRealtime()
        override fun today() = LocalDate.now().toString()
        override fun sim() = SubscriptionManager.getDefaultDataSubscriptionId()
        override fun bind(reported: (Link, Report) -> Unit, gone: (Link) -> Unit) = Binding(context, main, reported, gone).takeIf { it.begin() }
        override fun stayAwake(ms: Long) = if (ms > 0) awake.acquire(ms) else awake.release()
        override fun later(ms: Long, block: () -> Unit) {
            main.postDelayed({ Web.attempt(block) }, ms)
        }
        override fun tellServer() = Web.ifPaired(context) { wake() }
        override fun show() = later(0) { Web.get(context).showService() }

        override fun announce(id: Long, title: String, text: String) {
            val app = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            val notifications = context.getSystemService(NotificationManager::class.java)
            notifications.createNotificationChannel(NotificationChannel("share", "共享流量：新加的设备", NotificationManager.IMPORTANCE_HIGH))
            val note = Notification.Builder(context, "share")
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setContentIntent(app)
                .setAutoCancel(true)
                .build()
            notifications.notify("client $id", 3, note) // the next one must not take the place of this one
        }
    }

    /**
     * The binding to `:share`. Every way there and back catches everything: what comes when `:share` has just died would end this process
     * too, and then the SMS keep quiet for two hours, see [App]. The callbacks are on the main thread.
     */
    private class Binding(
        private val context: Context, private val main: Handler, private val reported: (Link, Report) -> Unit, private val gone: (Link) -> Unit,
    ) : Link, ServiceConnection {
        private var share: IShare? = null
        private var waiting: Order? = null // until `:share` is there
        private var over = false
        private val listener = object : IShareListener.Stub() {
            override fun changed(report: Bundle) {
                Web.attempt { Report.of(report).let { main.post { Web.attempt { reported(this@Binding, it) } } } }
            }
        }

        fun begin(): Boolean {
            val service = Intent().setComponent(ComponentName(context, "dev.smsrelay.share.ShareService"))
            // No other flag: like this `:share` counts as much as this process with its service, and has the network while the phone is locked.
            val begun = Web.attempt { context.bindService(service, this, Context.BIND_AUTO_CREATE) } == true
            if (!begun) close() // Android wants that all the same
            return begun
        }

        @Synchronized
        override fun order(order: Order) {
            val share = share
            if (share == null) waiting = order else Web.attempt { share.order(order.bundle(), listener) }
        }

        @Synchronized
        override fun close() {
            if (over) return
            over = true
            Web.attempt { share?.stop() }
            share = null
            Web.attempt { context.unbindService(this) }
        }

        override fun kill() {
            close()
            Web.attempt {
                val all = context.getSystemService(ActivityManager::class.java).runningAppProcesses.orEmpty() // only those of this app
                all.filter { it.processName == "${context.packageName}:share" }.forEach { Process.killProcess(it.pid) }
            }
        }

        @Synchronized
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            if (over) return
            share = IShare.Stub.asInterface(binder)
            waiting?.let(::order)
        }

        override fun onServiceDisconnected(name: ComponentName) = lost()
        override fun onBindingDied(name: ComponentName) = lost()
        override fun onNullBinding(name: ComponentName) = lost()

        /** Not waiting for it to come back: if it crashed once more, Android would take half an hour for the next time. */
        private fun lost() {
            close()
            Web.attempt { gone(this) }
        }
    }

    companion object {
        private const val MINUTE = 60_000L
        private const val PATIENCE_MS = 12_000L
        private const val QUIET_MS = 2 * MINUTE
        private const val IDLE_MS = 5 * MINUTE
        private const val REFRESH_MS = 5_000L

        private const val ADDED = "可以用这台手机的流量上网。不是你加的话，请马上在网页的「设置」里找到「共享流量」，移除它。"

        /** Rounded down. */
        fun inUse(bytes: Long) = "正在共享流量，今天" + when {
            bytes >= 1_000_000_000 -> " ${bytes / 1_000_000_000}.${bytes / 100_000_000 % 10} GB"
            bytes >= 1_000_000 -> " ${bytes / 1_000_000} MB"
            else -> "不到 1 MB"
        }

        private var instance: Sharing? = null

        @Synchronized
        fun get(context: Context) = instance ?: Sharing(Settings(context), ThisPhone(context.applicationContext)).also { instance = it }
    }
}

/** The button 停止 in the notification of [SyncService]. In the manifest, so that it also works when the process is gone. */
class StopSharingReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Web.attempt { Sharing.get(context).switchOff() }
    }
}
