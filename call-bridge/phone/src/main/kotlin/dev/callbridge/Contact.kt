package dev.callbridge

import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.IBinder
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** What the app tells this program, see [Link]. [apk]: where the app is installed. Never to be logged, because of the token. */
data class Orders(val address: String, val token: String, val apk: String)

/** The app that this program belongs to. */
interface App {
    fun installed(): Boolean
    /** By force, or disabled. To say hello would start it against the owner's will. */
    fun stopped(): Boolean
    /** Starts the app if need be, and blocks until it has answered. Null: the program is not wanted. Throws if there is no answer. */
    fun hello(): Orders?
    /** Does the process still run that has answered? */
    fun alive(): Boolean
}

/**
 * Says hello to the app: once at the start, and later whenever the app's process has ended or has something new to say. That can take
 * as long as an app needs to start, so all but the first are on a thread of their own, one after the other.
 * [quit] ends this program. The codes are explained at [Daemon].
 * [restart] lets it start again, but not while there is a call. Called every second until it has happened.
 * [gone]: the app's process has ended, and with it all that it was about to do.
 */
class Contact(
    private val app: App, private val now: () -> Long, private val quit: (Int, String) -> Nothing, private val restart: () -> Unit, private val gone: () -> Unit,
    private val patienceMs: Long = 30_000,      // Android itself waits 20 s for an app to start
) {
    private val news = Semaphore(0)
    private lateinit var orders: Orders
    private var outdated = false
    private var metAt = 0L
    private var helloAt: Long? = null       // null: the app is there
    private var tries = 0

    /** The first hello, when nothing else has begun yet. [apk]: where this program runs from. */
    fun meet(apk: String): Orders {
        endIfGone()
        val answer = try { within(patienceMs, app::hello) } catch (e: Exception) { quit(1, silence(e.cause ?: e)) }
        orders = answer ?: quit(0, UNWANTED)
        // Not 4, or it would go round without a pause if the two never agreed.
        if (orders.apk != apk) quit(1, "通信中转刚刚更新过，几秒后重新启动")
        metAt = now()
        return orders
    }

    fun start() = thread(name = "app", isDaemon = true) { while (true) look(news.tryAcquire(1, TimeUnit.SECONDS)) }

    /** From any thread: the app has something new to say. */
    fun changed() = news.release()

    /** Once a second, and at once if there is [news]. */
    fun look(news: Boolean) {
        if (helloAt == null && !app.alive()) {
            Log.line("通信中转退出了，稍后再找它")
            gone()
            later()
        }
        if (news || helloAt.let { it != null && now() >= it }) hello()
        if (outdated) restart()
    }

    private fun endIfGone() {
        // In the middle of an update there may be no app for a moment.
        for (left in 9 downTo 0) {
            if (app.installed()) break
            if (left == 0) quit(0, "手机里没有通信中转了，退出")
            Thread.sleep(patienceMs / 9)
        }
        if (app.stopped()) quit(5, "通信中转被强行停止或者停用了，退出。打开它，就会再启动")
    }

    private fun hello() {
        endIfGone()
        val answer = try { app.hello() } catch (e: Exception) {
            Log.line(silence(e))
            return later()
        } ?: quit(0, UNWANTED)
        if (helloAt != null) {
            Log.line("又找到通信中转了")
            metAt = now()
            helloAt = null
        }
        if (answer != orders && !outdated) Log.line("通信中转更新了，或者换了服务器，没有电话时就重新启动")
        outdated = answer != orders
    }

    /** From the beginning only if the app was there for a while. One that crashes at every start must not be started every 10 s. */
    private fun later() {
        if (helloAt == null && now() - metAt >= PAUSES_MS[1]) tries = 0
        helloAt = now() + PAUSES_MS[minOf(tries++, PAUSES_MS.lastIndex)]
    }

    private fun silence(e: Throwable) = "通信中转没有回应（${e.javaClass.simpleName}），稍后再试"

    private companion object {
        val PAUSES_MS = listOf(10_000L, 60_000L, 600_000L)
        const val UNWANTED = "通信中转里没有开启「打电话」，退出"
    }
}

/** [id]: its application id. [program]: what it gets in return. */
class InstalledApp(private val context: ShellContext, private val id: String, private val program: IProgram) : App {
    // Has to be kept: once it is collected, nobody hears of the end of the process.
    @Volatile private var process: IBinder? = null

    private fun info() = try {
        context.packageManager.getApplicationInfo(id, 0)
    } catch (e: PackageManager.NameNotFoundException) {
        null
    }

    override fun installed() = info() != null
    override fun stopped() = info().let { it != null && (!it.enabled || it.flags and ApplicationInfo.FLAG_STOPPED != 0) }

    override fun hello(): Orders? {
        val me = Bundle().apply { putBinder(Link.PROGRAM, program.asBinder()) }
        val answer = checkNotNull(context.callProvider(Link.authority(id), Link.HELLO, me))
        if (answer.isEmpty) return null
        fun text(key: String) = checkNotNull(answer.getString(key))
        val orders = Orders(text(Link.ADDRESS), text(Link.TOKEN), text(Link.APK))
        // Without a listener Android does not even tell [alive] that it has ended.
        process = checkNotNull(answer.getBinder(Link.APP)).apply { linkToDeath({}, 0) }
        return orders
    }

    override fun alive() = process?.isBinderAlive == true
}
