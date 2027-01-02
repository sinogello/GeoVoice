package dev.callbridge

import android.media.AudioManager
import android.net.LocalServerSocket
import android.os.Build
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import org.webrtc.PeerConnectionFactory
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.system.exitProcess

/**
 * `CLASSPATH=<apk> app_process / dev.callbridge.Daemon <application id>`, see calls.sh. That keeps it running, and acts on the exit code.
 * 0 it is not wanted (any more), or the app has been removed: the end, and the phone's settings are put back. 2 it cannot be started like
 * this, 3 it runs already, 5 the owner has stopped the app: the end, but the settings stay. 4 once more, at once. Anything else: once
 * more after 5 s.
 *
 * SIGTERM is not handled here, see [Guard].
 */
object Daemon {
    private val now: () -> Long = SystemClock::elapsedRealtime
    private val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "bridge") }
    private val limits = Limits(now)
    @Volatile private var context: ShellContext? = null
    private val phone = PhoneCall { context }
    private lateinit var contact: Contact
    private lateinit var sims: SimSwitch
    @Volatile private var signaling: Signaling? = null
    @Volatile private var bridge: Bridge? = null
    // Kept here so that they are never collected, which would release them.
    private var lock: LocalServerSocket? = null
    private var awake: PowerManager.WakeLock? = null

    @JvmStatic
    fun main(args: Array<String>) {
        Thread.setDefaultUncaughtExceptionHandler { _, e -> die("未捕获的异常", e) }
        val appId = args.firstOrNull() ?: quit(2, "用法：Daemon <application id>")
        lock = Guard.takeLock("dev.callbridge", 0) ?: quit(3, "已经有一个拨号程序在运行")
        // If the last one was killed during a call, its guard may still be hanging up.
        (Guard.takeLock(Guard.LOCK, 60_000) ?: quit(1, "上一次通话还没有收尾")).close()

        val context = ShellContext.create().also { this.context = it }
        awake = context.stayAwake("online")     // asleep, the phone would lose the connection and could not be called
        val journal = Journal(File(Link.DIR, "current-call"))
        val unfinished = journal.unfinished(now())
        unfinished?.second?.let {
            Log.line("上一次通话没有收尾，现在补上")
            val over = journal.settle(it.recheck(phone), phone, 60_000, now, restore = context::putBack)
            if (!over) quit(1, "上一次的电话还没有挂断，稍后再试")
        }
        // Whatever else may have gone wrong: with this left on, the owner would not hear anybody in their own calls.
        if (context.audio.mode == AudioManager.MODE_NORMAL) context.putBack(null, silenced = true)

        context.onSystemDeath { die("手机的系统重新启动了") }
        // A call from the page counts as long as Android does not know of it yet too: before it is dialled, and for a moment after that.
        val dataPhone = object : DataPhone by context {
            override fun inCall() = limits.running && limits.line.let { it == null || !it.seen && now() - it.dialedAt < Line.APPEAR_MS } || context.inCall()
        }
        sims = SimSwitch(dataPhone, File(Link.DIR, "data-sim"), later = { ms, task -> executor.schedule(safely(task), ms, TimeUnit.MILLISECONDS) })
        sims.recover()
        val apk = System.getenv("CLASSPATH").orEmpty().substringBefore(':')
        contact = Contact(InstalledApp(context, appId, program), now, ::quit, ::restart, gone = { sims.end(keep = false) })
        val orders = contact.meet(apk)
        journal.end()       // not before: from now on the server can be told
        val url = try { Signaling.url(orders.address) } catch (e: IllegalArgumentException) {
            quit(2, "服务器的地址不对，要以 https:// 开头")
        }
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context)
                .setNativeLibraryLoader { System.load(apk + LIBRARY); true }.createInitializationOptions()
        )

        lateinit var bridge: Bridge
        val signaling = Signaling(
            url, orders.token,
            inCall = { limits.running || bridge.offering },
            onUp = { limits.socketUp(); post { bridge.connected() } },
            onDown = limits::socketDown,
            onText = { text -> post { bridge.message(text) } },
        )
        val host = AndroidHost(context, journal, tick = { bridge.tick() }, send = { signaling.send(it) })
        bridge = Bridge(host, phone, limits, signaling::send, now, unfinished?.first)
        this.signaling = signaling
        this.bridge = bridge

        context.audio.addOnModeChangedListener(executor) {
            post { bridge.keepSilent() }
            executor.schedule(safely { bridge.sayHello() }, 1, TimeUnit.SECONDS)
        }
        // Nothing tells this program when a SIM is taken out or put in.
        executor.scheduleWithFixedDelay(safely { if (!limits.running) bridge.sayHello() }, 1, 1, TimeUnit.MINUTES)
        executor.scheduleWithFixedDelay(safely { if (!limits.running) bridge.watch() }, 500, 500, TimeUnit.MILLISECONDS)
        Watchdog(limits) { die(it) }.start()
        contact.start()
        Log.line("拨号程序 ${BuildConfig.VERSION_NAME} 已启动")
        signaling.connect()
        Looper.loop()
    }

    /** For the app. Its calls come on threads of their own. */
    private val program = object : IProgram.Stub() {
        override fun problem() = signaling.let { if (it == null) Signaling.CONNECTING else it.problem }
        override fun busy() = limits.running || bridge?.offering == true
        override fun changed() = contact.changed()
        override fun stop(): Unit = quit(0, "通信中转让它停止，退出")
        override fun closeQuestion() {
            try { context?.closeSystemDialogs() } catch (e: Exception) { Log.line("关不掉手机的询问：$e") }
        }
        // Stricter than on the way back: that must not wait for a call which only this program still believes in.
        override fun useSim(sub: Int, seconds: Int) = if (busy()) SimSwitch.IN_CALL else sims.use(sub, seconds * 1_000L)
        override fun endSim(keep: Boolean) = sims.end(keep)
    }

    /** Unless there is a call, or a guard that still hangs up. On the executor, so that none can begin in between. */
    private fun restart() = post { if (bridge?.idle == true && Guard.takeLock(Guard.LOCK, 0) != null) quit(4, "重新启动") }

    private fun post(task: () -> Unit) = executor.execute(safely(task))

    // An executor swallows what its tasks throw.
    private fun safely(task: () -> Unit) = Runnable { try { task() } catch (e: Throwable) { die("执行线程出错", e) } }

    /** From any thread. If there is a call the guard hangs up. */
    private fun quit(code: Int, why: String): Nothing {
        if (::sims.isInitialized) sims.leave()
        Log.line(why)
        exitProcess(code)
    }

    /** The last way out, from any thread: hangs up right here. The guard process does the rest. The app shows the last line to the owner. */
    private fun die(why: String, error: Throwable? = null) {
        if (error != null) Log.line(error.stackTraceToString().trim())
        Log.line("$why${error?.let { "（${it.javaClass.simpleName}）" }.orEmpty()}，退出")
        try {
            limits.line?.let { phone.endCall(it, 10_000, now) }
        } finally {
            Runtime.getRuntime().halt(1)
        }
    }

    private class AndroidHost(
        private val context: ShellContext, private val journal: Journal, private val tick: () -> Unit, private val send: (String) -> Unit,
    ) : Host {
        private var timer: ScheduledFuture<*>? = null
        // The name in the system settings, as the app shows it. Its way of reading it needs a process that the system knows as an app.
        private val model = Shell.run("settings", "get", "global", "device_name")
            ?.takeIf { it.code == 0 }?.let { Dumps.setting(it.text) } ?: Build.MODEL

        override fun inCallMode() = context.mode() == AudioManager.MODE_IN_CALL
        override fun inCall() = context.inCall()

        override fun hello(sims: List<Sim>, busy: Boolean) = Messages.hello(model, BuildConfig.VERSION_NAME, sims, busy)

        override fun guard() = GuardProcess(journal)

        override fun media(callId: String, test: Boolean, micMuted: Boolean, servers: List<IceServer>, guard: GuardLink) =
            RtcSession(callId, servers, CallAudio(context, test, micMuted, guard), limits, ::post, send)

        override fun ticking(on: Boolean) {
            timer?.cancel(false)
            timer = if (on) executor.scheduleWithFixedDelay(safely(tick), 0, 250, TimeUnit.MILLISECONDS) else null
        }

        override fun remember(callId: String?) = if (callId == null) journal.end() else journal.begin(callId)
    }

    private const val LIBRARY = "!/lib/arm64-v8a/libjingle_peerconnection_so.so"
}
