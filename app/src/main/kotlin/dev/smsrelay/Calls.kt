package dev.smsrelay

import android.Manifest
import android.content.Context
import android.database.ContentObserver
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Binder
import android.os.Bundle
import android.os.PowerManager
import android.os.RemoteException
import android.os.SystemClock
import android.provider.Settings.Global
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import dev.callbridge.IProgram
import dev.callbridge.Link
import dev.smsrelay.adb.Adb
import dev.smsrelay.adb.AdbConnection
import dev.smsrelay.adb.AdbKey
import dev.smsrelay.adb.AdbPorts
import dev.smsrelay.adb.NotPaired
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/**
 * Keeps the call program running. That has to be the shell user, because no permission lets an app hear and speak in a SIM call, and so the
 * app can start it only through the phone's own wireless debugging. After that it runs by itself, and when it crashes it comes back by
 * itself, but not when the phone has been restarted. There is one of these in the process.
 */
class Calls private constructor(private val context: Context) : CallStarter.Host {
    private val settings = Settings(context)
    private val me = Binder() // the program hears when this process ends
    private val worker = Executors.newSingleThreadScheduledExecutor { Thread(it, "calls") }
    private val awake = context.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "smsrelay:calls").apply { setReferenceCounted(false) }

    @Volatile private var program: IProgram? = null
    @Volatile private var starting = false
    @Volatile private var asking = false
    @Volatile private var down: CallState.Down? = null
    @Volatile private var justPaired = false
    private var triedAt = -MINUTE // only on [worker]
    private var answer: AutoCloseable? = null // too: the last [awaitAnswer]
    private var looking: Future<*>? = null

    init {
        context.contentResolver.registerContentObserver(Global.getUriFor(WIRELESS), false, object : ContentObserver(null) {
            /** Perhaps the owner has switched it on, or has just allowed it in this Wi-Fi. */
            override fun onChange(selfChange: Boolean) {
                Web.attempt {
                    if (!starting && wanted()) later(1_000) {
                        if (starting || !wanted() || !debugging()) return@later
                        if (settings.callsNeedHelp) settings.callsBoot = -1 // on such a phone that is how the owner asks for it
                        start()
                    }
                }
            }
        })
    }

    val state: CallState
        get() {
            if (!settings.calls) return CallState.Off
            try {
                program?.let { return if (asking) CallState.Asking else CallState.Running(it.problem(), settings.callsAsk) }
            } catch (_: RemoteException) {
                // It has just ended.
            }
            return down.takeUnless { starting } ?: CallState.Starting
        }

    /** There is a call, or the phone rings: not the time to switch anything off. */
    val busy: Boolean
        get() = try { program?.busy() == true } catch (_: RemoteException) { false }

    // ---- what only the shell may do, for [SimChoice]

    /** See IProgram.useSim. Null: the program does not run. */
    fun useSim(sim: Int, seconds: Int): Int? = Web.attempt { program?.useSim(sim, seconds) }

    /** See IProgram.endSim. */
    fun endSim(keep: Boolean) = Web.attempt { program?.endSim(keep) } == true

    // ---- what the owner does

    /**
     * Has the phone accept this app as a computer that may debug it. [port] and [code]: what it shows for that. Blocks. Throws
     * [dev.smsrelay.adb.WrongCode], or another IOException if the phone does not answer.
     */
    fun pair(port: Int, code: String) {
        val key = settings.adbKey?.let(AdbKey::of) ?: AdbKey.create()
        Adb.pair(port, code, key, "GeoVoice")
        settings.adbKey = key.saved
        settings.wirelessForCalls = true // the owner has only just switched it on for this
        justPaired = true
    }

    /** The owner wants calls. The rest happens in the background, see [state]: it may turn out that the phone has to be paired first. */
    fun switchOn() {
        settings.calls = true
        retry()
    }

    /**
     * Tries again at once, in the background. Starts it anew if the phone has refused something: the owner may have allowed that by now. If it runs, and
     * all that is missing is that the owner allows wireless debugging in this Wi-Fi for good, the phone only asks for that.
     */
    fun retry() {
        if (program != null && settings.callsAsk && !settings.callsNeedHelp) {
            asking = true
            return worker.execute { Web.attempt(::ask) }
        }
        settings.callsBoot = -1
        starting = true
        worker.execute {
            Web.attempt {
                if (settings.callsNeedHelp && debugging() && !busy) stop()
                start(5_000) // there are phones on which the service itself starts anew once calls.sh has switched USB debugging on
            }
        }
    }

    /** Ends the call program. After that the phone's settings are put back as they were. Blocks. */
    fun switchOff() {
        settings.calls = false
        stop()
        // At once if there has been no program since the phone was restarted: then none comes back, and the owner may be about to uninstall the app.
        if (settings.callsBoot == boot()) restoreLater() else restore()
        wirelessOff()
        tellServer()
    }

    // ---- what happens

    /** The program has come. It gets what it has to know, or nothing at all: then it is not wanted. */
    fun hello(program: IProgram): Bundle {
        val pairing = settings.server.takeIf { settings.calls } ?: return Bundle.EMPTY.also { putBack() }
        program.asBinder().linkToDeath({ gone(program) }, 0)
        this.program = program
        settings.callsBoot = boot()
        if (!starting) wirelessOff()
        tellServer()
        return Bundle().apply {
            putBinder(Link.APP, me)
            putString(Link.APK, context.applicationInfo.sourceDir)
            putString(Link.ADDRESS, pairing.address)
            putString(Link.TOKEN, pairing.token)
        }
    }

    private fun gone(which: IProgram) {
        if (program?.asBinder() !== which.asBinder()) return
        program = null
        down = null
        look(RETURN_MS)
    }

    /** This process has been started. If the phone has not, then the program most likely still runs, and will come. */
    fun processStarted() {
        look(if (settings.callsBoot == boot()) RETURN_MS else 0)
        restoreLater()
    }

    /** Nothing has happened. */
    fun hourly() {
        // Perhaps the phone asks the owner whether it is all right in this Wi-Fi. Not again every hour, but Android 17 does not tell when the answer has come.
        if (down?.trouble != Trouble.NO_PORT || debugging()) look()
    }

    /** Something has happened that may let it start now. Or in a minute, if the last try has only just failed. */
    @Synchronized
    fun look(ms: Long = 0) {
        if (!wanted()) return
        looking?.cancel(false)
        looking = later(ms) {
            val early = triedAt + MINUTE - SystemClock.elapsedRealtime()
            // A few times, because some of what is in the way passes by itself, above all right after a restart of the phone.
            if (early > 0) look(early) else start(10_000, MINUTE)
        }
    }

    /** The address or the token of the server is another one, or whether it knows this phone. */
    fun pairingChanged() {
        if (Web.attempt { program?.changed() } != null) return
        look()
        restoreLater()
    }

    /** The owner wants calls, and the server knows this phone. */
    private val on get() = settings.calls && settings.server != null

    // For two of the troubles the owner has to come here.
    private fun wanted() = on && program == null && down?.trouble != Trouble.NOT_PAIRED && down?.trouble != Trouble.SWITCHED_OFF

    private fun later(ms: Long, block: () -> Unit): Future<*> {
        awake.acquire(3 * MINUTE)
        return worker.schedule({ Web.attempt(block) }, ms, TimeUnit.MILLISECONDS)
    }

    /** Only on [worker]. [again]: how long to wait before the next try if this one fails, and the one after that. */
    private fun start(vararg again: Long) {
        try {
            answer?.close()
            if (!on || program != null) return
            starting = true
            awake.acquire(3 * MINUTE)
            down = CallStarter(this).start(
                again = settings.callsBoot >= 0,
                switchOff = settings.wirelessForCalls,
            )
            if (down == null) justPaired = false
            when (down?.trouble) {
                // Nothing has been done, or the owner still has to answer the phone, and then it is on because of this try.
                Trouble.NO_WIFI, Trouble.DEBUGGING_OFF, Trouble.NOT_PAIRED, Trouble.NO_PORT -> Unit
                null, Trouble.SWITCHED_OFF, Trouble.BUSY, Trouble.FAILED -> settings.wirelessForCalls = false
            }
            when (down?.trouble) {
                // It runs, or something has to happen first.
                null, Trouble.NO_WIFI, Trouble.DEBUGGING_OFF, Trouble.NOT_PAIRED, Trouble.SWITCHED_OFF -> return
                Trouble.NO_PORT, Trouble.BUSY, Trouble.FAILED -> triedAt = SystemClock.elapsedRealtime()
            }
            if (again.isNotEmpty()) later(again[0]) { if (wanted()) start(*again.drop(1).toLongArray()) }
            else if (down?.trouble == Trouble.NO_PORT) awaitAnswer()
        } finally {
            starting = false
            restoreLater() // if it has been switched off in the meantime
            tellServer()
        }
    }

    /**
     * What the phone asks about this Wi-Fi may still be on its screen when the last try is over. Android 17 does not say when the answer has come,
     * but then the service is there.
     */
    private fun awaitAnswer() {
        val watch = AdbPorts(context).appearing { later(0) { if (wanted()) start() } }
        answer = watch
        later(10 * MINUTE) { watch.close() }
    }

    /** See [retry]. */
    private fun ask() {
        try {
            awake.acquire(3 * MINUTE)
            settings.callsAsk = CallStarter(this).asks(switchOff = settings.wirelessForCalls)
        } finally {
            settings.wirelessForCalls = false
            asking = false
        }
    }

    private fun stop() {
        val program = program ?: return
        Web.attempt { program.stop() }
        if (await(10_000) { !program.asBinder().isBinderAlive }) putBack()
    }

    /** When the program has ended because it is not wanted, calls.sh puts the phone's settings back, once it has hung up. So this is as it was at first. */
    private fun putBack() {
        settings.changedForCalls = emptyMap()
        settings.callsBoot = -1
    }

    /**
     * For when there is no program. Not at once, because one may be about to come back, or its guard may be hanging up: without USB debugging that would
     * be the end of it. As a job, because without a server nothing keeps this process.
     */
    private fun restoreLater() {
        if (on || settings.changedForCalls.isEmpty()) return
        WorkManager.getInstance(context).enqueueUniqueWork(
            "calls off", ExistingWorkPolicy.REPLACE, OneTimeWorkRequest.Builder(RestoreWorker::class.java).setInitialDelay(1, TimeUnit.MINUTES).build(),
        )
    }

    /** What the phone does not let the app put back stays noted. */
    fun restore() {
        if (on || settings.changedForCalls.isEmpty()) return
        settings.changedForCalls = settings.changedForCalls.filterNot { (name, was) ->
            Web.attempt { Global.putString(context.contentResolver, name, was.takeUnless { it == "null" }) } == true
        }
        settings.callsBoot = -1 // it is not the owner who has switched USB debugging off
    }

    /** If this process has ended in the middle of a start, wireless debugging is still on. */
    private fun wirelessOff() {
        if (settings.wirelessForCalls) later(0) {
            if (!settings.wirelessForCalls) return@later // a start has seen to it in the meantime
            debug(false)
            settings.wirelessForCalls = false
        }
    }

    private fun tellServer() = Web.ifPaired(context) { wake() }

    private fun boot() = Global.getInt(context.contentResolver, Global.BOOT_COUNT, 0)

    // ---- what the starter needs

    @Suppress("DEPRECATION") // the callbacks that replace it do not say what there is now
    override fun onWifi(): Boolean {
        val networks = context.getSystemService(ConnectivityManager::class.java)
        return networks.allNetworks.any { networks.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true }
    }

    /** Newer versions of Android tell every app that it is off, so this looks for the service itself before it believes that. */
    override fun debugging() =
        Web.attempt { Global.getInt(context.contentResolver, WIRELESS, 0) } == 1 || AdbPorts(context).connecting(4_000) != null

    /**
     * calls.sh gets the app the permission for it, but there are phones where that is not enough, and the next version of Android is going to be like
     * that. From Android 17 on it stays on across restarts, so there the owner has to switch it on only once.
     */
    override fun debug(on: Boolean) = try {
        if (on) settings.wirelessForCalls = true
        Global.putInt(context.contentResolver, WIRELESS, if (on) 1 else 0).also { Thread.sleep(500) } // Android looks a moment later, and misses what is over by then
    } catch (_: SecurityException) {
        false
    }

    override fun port(ms: Long) = AdbPorts(context).connecting(ms)

    override fun answers(port: Int) = !await(3_000) { !Adb.isThere(port) }

    override fun closeQuestion() {
        Thread.sleep(1_000) // it may only just be coming up
        Web.attempt { program?.closeQuestion() }
    }

    override fun calls(port: Int, verb: String) = connect(port).use { it.shell(Link.command(verb, context.packageName)) }

    private fun connect(port: Int): AdbConnection {
        val key = AdbKey.of(settings.adbKey ?: throw NotPaired())
        if (justPaired) repeat(5) {
            try {
                return Adb.connect(port, key)
            } catch (_: NotPaired) {
                Thread.sleep(1_000) // the phone may not have written the key down yet
            }
        }
        return Adb.connect(port, key)
    }

    override fun changed(was: Map<String, String>) {
        settings.changedForCalls += was
    }

    override fun prepared(refused: List<String>, asks: Boolean) {
        // Some phones say that the permission is granted when it is not.
        settings.callsNeedHelp = refused.isNotEmpty() || !SimInfo.granted(context, Manifest.permission.WRITE_SECURE_SETTINGS)
        settings.callsAsk = asks
    }

    override fun hello() = await(20_000) { program != null }

    private fun await(ms: Long, done: () -> Boolean): Boolean {
        val start = SystemClock.elapsedRealtime()
        while (!done()) {
            if (SystemClock.elapsedRealtime() - start >= ms) return false
            Thread.sleep(200)
        }
        return true
    }

    companion object {
        private const val WIRELESS = "adb_wifi_enabled"
        private const val MINUTE = 60_000L

        /** By then the program has started again after a crash of its own, or said hello again after one of this process. */
        private const val RETURN_MS = 25_000L

        private var instance: Calls? = null

        @Synchronized
        fun get(context: Context) = instance ?: Calls(context.applicationContext).also { instance = it }
    }
}
