package dev.smsrelay

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import android.provider.Settings as SystemSettings

/** The second way for SMS besides Telegram: to the owner's own server and its web page. There is one of these in the process. */
class Web private constructor(private val context: Context) : Loop.Host {
    private val settings = Settings(context)
    private val store = Store(
        AndroidDb(context),
        SystemSettings.Global.getInt(context.contentResolver, SystemSettings.Global.BOOT_COUNT, 0),
        System::currentTimeMillis,
    ).apply { retryRefused() }
    private val loop = Loop(store, Sender(store, PhoneSms(context), SystemClock::elapsedRealtime), this)
    private val alarms = context.getSystemService(AlarmManager::class.java)
    private val wakeLock = newWakeLock("smsrelay:web")
    private val marker = Executors.newSingleThreadExecutor()
    private var service: SyncService? = null

    // ---- what the rest of the app calls

    fun received(sms: IncomingSms) = store.received(sms)

    fun result(id: String, part: Int, code: Int) {
        if (store.result(id, part, code)) wake()
    }

    /** Tells the loop that there is news, and starts it if it does not run. */
    fun wake() {
        loop.wake()
        if (start() || !wanted()) return
        // Without the exemption from battery optimisation Android refuses the service in the background. Then a job does one round.
        WorkManager.getInstance(context).enqueueUniqueWork(
            "web once", ExistingWorkPolicy.APPEND_OR_REPLACE, OneTimeWorkRequest.from(HourlyWorker::class.java),
        )
    }

    /** False if Android does not let the service start, or if it should not run. */
    fun start(): Boolean {
        settings.quietUntil?.let { alarm(it - System.currentTimeMillis()) }
        if (!wanted()) return false
        if (loop.running) return true
        stayAwake(true) // until the loop runs
        // Not only when pairing: the process can end before WorkManager has written it down.
        attempt {
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                HOURLY, ExistingPeriodicWorkPolicy.KEEP, PeriodicWorkRequest.Builder(HourlyWorker::class.java, 1, TimeUnit.HOURS).build(),
            )
        }
        return attempt { context.startForegroundService(Intent(context, SyncService::class.java)) } != null
    }

    fun onAlarm() {
        if (loop.running) loop.onAlarm() else start()
    }

    fun networkChanged() {
        loop.networkChanged()
        attempt { Calls.get(context).look(3_000) } // Android has to know this Wi-Fi first
    }

    /** Also tries again after the server has rejected this phone. */
    fun hourly() {
        attempt { Calls.get(context).hourly() }
        if (start() || settings.quietUntil != null) return
        if (loop.once() && settings.rejected) {
            settings.rejected = false
            start()
            attempt { Calls.get(context).pairingChanged() }
        }
    }

    /** Blocks; throws if it does not work, and then everything stays as it was. */
    fun pair(address: String, code: String) {
        val token = ServerApi(address).pair(code, phoneId(), phone())
        loop.alone {
            val before = settings.pairing
            if (before?.address != address) store.clear()
            settings.pairing = Pairing(address, token)
            // Another id at the same server is another user of it. Nobody has asked the owner whether they may use the mobile data.
            val isSame = before?.address == address && before.token.substringBefore('.') == token.substringBefore('.')
            if (!isSame) forgetSharing()
        }
        start()
        attempt { Calls.get(context).pairingChanged() }
    }

    /** For a server that has moved. Blocks; throws if it does not know this phone there, and then everything stays as it was. */
    fun move(address: String) {
        val awake = newWakeLock("smsrelay:move")
        awake.acquire(90_000) // no timeout counts while the phone sleeps, and until this is over nothing is uploaded
        try {
            loop.move(address)
        } finally {
            attempt { wake() }
            awake.release()
        }
    }

    /** Blocks until a request under way is over. Calls and sharing end too, and have to be switched on again for the next server. */
    fun unpair() {
        settings.pairing = null
        attempt { Sharing.get(context).switchOff() } // at once, the rest can take a while
        attempt { Calls.get(context).switchOff() }
        loop.alone {
            forgetSharing() // not before: the loop may just have noted something
            store.clear()
        }
        WorkManager.getInstance(context).cancelUniqueWork(HOURLY)
    }

    private fun forgetSharing() {
        attempt { Sharing.get(context).forget() }
        attempt { SimChoice.get(context).forget() }
    }

    fun status() = ServerStatus(
        paired = settings.pairing != null, rejected = settings.rejected, quietUntil = settings.quietUntil,
        connected = loop.connected, problem = loop.problem, counts = store.counts(),
    )

    /** The server does. What it has said last is some minutes old at most. */
    val answers: Boolean get() = loop.connected

    // ---- the service. Both on the main thread.

    fun serviceStarted(service: SyncService) {
        this.service = service
        attempt { Sharing.get(context).serviceRuns(true) }
        if (wanted()) loop.start() else ended()
    }

    fun serviceGone(service: SyncService) {
        if (this.service !== service) return
        this.service = null
        loop.stop()
        attempt { Sharing.get(context).serviceRuns(false) }
    }

    /** See [SyncService.show]. On the main thread too. */
    fun showService() {
        service?.show()
    }

    // ---- what the loop needs

    override fun now() = SystemClock.elapsedRealtime()
    override fun pairing() = settings.pairing
    override fun wanted() = settings.server != null && settings.quietUntil == null
    override fun phone() = PhoneInfo.json(context)

    override fun alarm(ms: Long) {
        val at = SystemClock.elapsedRealtime() + ms
        val intent = PendingIntent.getBroadcast(context, 0, Intent(context, WakeReceiver::class.java), PendingIntent.FLAG_IMMUTABLE)
        try {
            if (alarms.canScheduleExactAlarms()) {
                return alarms.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, intent)
            }
        } catch (_: SecurityException) {
            // Allowed only while the app is exempt from battery optimisation, and that has just changed.
        }
        alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, intent)
    }

    // It ends by itself, in case something goes wrong.
    override fun stayAwake(on: Boolean) = if (on) wakeLock.acquire(60_000) else wakeLock.release()

    override fun rejected(pairing: Pairing) {
        if (settings.pairing != pairing) return
        settings.rejected = true
        attempt { Calls.get(context).pairingChanged() } // it would go on trying, and keep the phone awake for that
        attempt { Sharing.get(context).letGo() } // the same
    }

    override fun moved(to: Pairing) {
        settings.pairing = to
        settings.rejected = false // the token is the same, and at the old address it may have been refused
        attempt { Calls.get(context).pairingChanged() }
        attempt { Sharing.get(context).letGo() } // it is connected to the old one. The next number comes from the new one
    }

    override fun switchTelegram(on: Boolean) {
        settings.enabled = on
    }

    override fun share(wish: ShareWish?) {
        attempt { Sharing.get(context).take(wish) }
        attempt { SimChoice.get(context).take(wish?.choose) }
    }

    /** The first way that has worked marks an SMS as read; [MarkRead] knows if Telegram was faster. */
    override fun uploaded(events: List<Store.Event>) {
        if (!settings.markRead) return
        val received = events.map { JSONObject(it.body) }.filter { it.optString("type") == "sms.received" }
        for (sms in received) marker.execute {
            attempt {
                val awake = newWakeLock("smsrelay:read")
                awake.acquire(10_000)
                MarkRead.mark(context, MarkRead.snippet(sms.getString("text")), sms.getLong("at"))
                awake.release()
            }
        }
    }

    override fun ended() {
        Handler(context.mainLooper).post { attempt { if (!loop.running) service?.finish() } }
    }

    // ----

    private fun newWakeLock(name: String) = context.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, name).apply { setReferenceCounted(false) }

    /** ANDROID_ID alone is the same for the debug build of this app. */
    private fun phoneId(): String {
        val id = SystemSettings.Secure.getString(context.contentResolver, SystemSettings.Secure.ANDROID_ID)
        return MessageDigest.getInstance("SHA-256").digest("${context.packageName}:$id".toByteArray()).joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val HOURLY = "web"
        private var instance: Web? = null

        @Synchronized
        fun get(context: Context) = instance ?: Web(context.applicationContext).also { instance = it }

        /** For every way from Android into this part: nothing that goes wrong in here may reach the rest of the app. */
        fun ifPaired(context: Context, block: Web.() -> Unit) {
            attempt { if (Settings(context).pairing != null) get(context).block() }
        }

        /** Null if it did not work. Only the kind of error is logged, because the message may quote an SMS. */
        fun <T> attempt(block: () -> T): T? = try {
            block()
        } catch (e: Throwable) {
            Log.w("smsrelay", "${e.javaClass.name} ${e.stackTrace.take(6).joinToString(" < ")}")
            null
        }
    }
}
