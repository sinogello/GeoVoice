package dev.smsrelay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import dev.smsrelay.adb.AdbPorts
import dev.smsrelay.adb.WrongCode
import kotlin.concurrent.thread

/**
 * Has the phone's wireless debugging accept this app, which the owner does once. For that the phone shows six digits, on a page that gives
 * them up as soon as the owner leaves it. So they cannot be typed into the app: a notification takes them, over that page, and the screen
 * of the app may be gone by then. All of this is on the main thread.
 */
class CallSetup(private val phone: Phone) {

    interface Phone {
        /** Whether the owner lets the app show notifications. */
        val canShow: Boolean
        val calls: CallState

        /** Calls [changed] with the port when the phone shows digits, and with null when it does not any more. */
        fun watch(changed: (Int?) -> Unit): AutoCloseable

        /** [Calls.pair] in the background, and then [done] with what has gone wrong, or null. */
        fun pair(port: Int, code: String, done: (Throwable?) -> Unit)
        fun switchOn()

        /** In place of the last one. Null: only takes that away. */
        fun show(note: Note?)
        fun later(ms: Long, block: () -> Unit)
    }

    /**
     * What the notification says. [port]: it has a field for the digits, and this is where they count. [loud]: the owner should look now.
     * [over]: nothing follows, and a tap opens the app. Before that a tap does nothing: it would lead away from the page with the digits.
     */
    data class Note(val title: String, val text: String, val port: Int? = null, val loud: Boolean = false, val over: Boolean = false)

    enum class Step { ASKING, PAIRING }

    private var watch: AutoCloseable? = null
    private var port: Int? = null // while the phone shows digits
    private var problem: String? = null // with the digits that were typed last
    private var pairing = false
    private var turn = 0 // what an earlier one has put off or begun does not count any more

    /** Null: it does not run. */
    val step: Step?
        get() = when {
            watch == null -> null
            pairing -> Step.PAIRING
            else -> Step.ASKING
        }

    /** False if the app may not show notifications: then there is nowhere to type the digits. */
    fun begin(): Boolean {
        if (!phone.canShow) return false
        if (watch == null) {
            watch = phone.watch(::portChanged)
            ask(loud = false)
        }
        return true
    }

    fun end() {
        stop()
        phone.show(null)
    }

    private fun stop() {
        turn++
        watch?.close()
        watch = null
        port = null
        problem = null
        pairing = false
    }

    private fun portChanged(port: Int?) {
        if (watch == null || port == this.port) return
        this.port = port
        if (port != null) problem = null // these are new digits
        if (!pairing) ask(loud = port != null)
    }

    /** If nothing comes of it for a long time, that is the end. */
    private fun ask(loud: Boolean) {
        val now = ++turn
        phone.later(PATIENCE_MS) { if (now == turn) end() }
        phone.show(if (port == null) Note("先让手机显示配对码", problem ?: OPEN, loud = loud) else Note(ENTER, problem ?: HERE, port, loud))
    }

    /** What has been typed. If the process has been started just for this, then [port] is all that is left of what was before. */
    fun answer(port: Int, typed: String) {
        if (pairing) return // tapped twice, and the first one is on its way
        begin()
        val code = code(typed) ?: return phone.show(Note(ENTER, "⚠️ 配对码是 6 位数字，请再填一次。", port, loud = true))
        pairing = true
        val now = ++turn
        phone.show(Note("正在配对…", "请等几秒。"))
        phone.pair(port, code) { e ->
            when {
                now != turn -> Unit // the owner has cancelled it
                e == null -> paired()
                else -> {
                    pairing = false
                    problem = if (e is WrongCode) WRONG else "⚠️ 没有配对成功（${e.javaClass.simpleName}）。$ANEW"
                    ask(loud = true)
                }
            }
        }
    }

    private fun paired() {
        stop()
        phone.switchOn()
        phone.show(STARTING)
        follow(STARTING, FOLLOW_S)
    }

    /** Says what becomes of it, for [seconds] more. */
    private fun follow(last: Note, seconds: Int) {
        val now = ++turn
        phone.later(1_000) {
            if (now != turn) return@later
            val calls = phone.calls
            val note = note(calls, final = seconds == 1)
            if (note != last) phone.show(note)
            val works = calls is CallState.Running && calls.problem == null
            if (note != null && seconds > 1 && !works) follow(note, seconds - 1)
        }
    }

    private fun note(calls: CallState, final: Boolean): Note? = when (calls) {
        CallState.Off -> null
        CallState.Starting, CallState.Asking ->
            if (final) Note("还在启动电话功能", "有没有启动好，在本 App 里能看到。$TAP", over = true) else STARTING
        is CallState.Down -> Note(NOT_YET, "${calls.advice()}$TAP", loud = true, over = true)
        is CallState.Running -> when {
            calls.problem == null && calls.asks -> Note("✅ 可以打电话了，还差一步", FOR_GOOD, loud = true, over = true)
            calls.problem == null -> Note("✅ 可以打电话了", "在网页上就能用这台手机打电话、接电话。", loud = true, over = true)
            final -> Note(NOT_YET, "${calls.problem}。$TAP", loud = true, over = true)
            else -> STARTING // it has only just come
        }
    }

    private class ThisPhone(private val context: Context) : Phone {
        private val main = Handler(context.mainLooper)
        private val notifications = context.getSystemService(NotificationManager::class.java)

        init {
            notifications.createNotificationChannel(NotificationChannel(CHANNEL, "开启打电话", NotificationManager.IMPORTANCE_HIGH))
        }

        override val canShow
            get() = notifications.areNotificationsEnabled() &&
                notifications.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
        override val calls get() = Calls.get(context).state

        override fun watch(changed: (Int?) -> Unit) = AdbPorts(context).pairing { port -> later(0) { changed(port) } }

        override fun pair(port: Int, code: String, done: (Throwable?) -> Unit) {
            thread(name = "pair") {
                val e = runCatching { Calls.get(context).pair(port, code) }.exceptionOrNull()
                later(0) { done(e) }
            }
        }

        override fun switchOn() = Calls.get(context).switchOn()

        override fun later(ms: Long, block: () -> Unit) {
            main.postDelayed({ Web.attempt(block) }, ms)
        }

        override fun show(note: Note?) {
            if (note == null) return notifications.cancel(ID)
            val app = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
            val builder = Notification.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_launcher_monochrome)
                .setContentTitle(note.title)
                .setContentText(note.text)
                .setStyle(Notification.BigTextStyle().bigText(note.text))
                .setContentIntent(app.takeIf { note.over })
                .setAutoCancel(note.over)
                .setOngoing(!note.over)
                .setTimeoutAfter(PATIENCE_MS) // if this process dies, nobody else takes it away
            // This is how Android itself keeps a single notification of a loud channel quiet.
            if (!note.loud) builder.setGroup("silent").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            if (note.port != null) builder.addAction(field(note.port))
            notifications.notify(ID, builder.build())
        }

        private fun field(port: Int): Notification.Action {
            val answer = Intent(context, CodeReceiver::class.java).putExtra(PORT, port).addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
            // Mutable: Android adds what has been typed.
            val send = PendingIntent.getBroadcast(context, 0, answer, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val digits = RemoteInput.Builder(CODE).setLabel("6 位数字").build()
            return Notification.Action.Builder(null, "填写配对码", send).addRemoteInput(digits).build()
        }
    }

    companion object {
        const val PORT = "port"
        const val CODE = "code"
        private const val CHANNEL = "calls"
        private const val ID = 2 // 1 is the one of SyncService
        private const val PATIENCE_MS = 10 * 60_000L
        private const val FOLLOW_S = 60

        /** The line on the page 无线调试 that has the phone show the digits, as Android calls it. */
        val WITH_CODE = if (Build.VERSION.SDK_INT >= 37) "「输入配对码配对设备」" else "「使用配对码配对设备」"

        private val OPEN = "打开「无线调试」，点$WITH_CODE。手机显示 6 位数字以后，不要离开那个页面，把数字填在这条通知里。"
        private const val ENTER = "输入 6 位配对码"
        private const val HERE = "把手机上显示的 6 位数字填在这里。"

        /** After a mistake the phone goes on showing the same digits. Only the 20th makes it give up. */
        private val WRONG = "⚠️ 配对码不对，请再填一次。手机上已经没有数字的话，再点一次$WITH_CODE，会显示新的数字。"
        private val ANEW = "关掉显示数字的窗口，再点一次$WITH_CODE，填新的数字。"
        private const val NOT_YET = "⚠️ 现在还不能打电话"
        private const val FOR_GOOD = "刚才手机问是否允许无线调试时，没有勾上「始终允许」，所以手机重启后，电话功能不会自己启动。点这条通知，打开本 App，再点「重试」。"
        private const val TAP = "\n\n点这条通知，打开本 App。"
        private val STARTING = Note("正在启动电话功能", "已经配对好了，一般不到一分钟就能用。")

        /** The six digits in what has been typed, or null. There may be blanks between them, and some keyboards write wide ones. */
        fun code(typed: String) = typed.mapNotNull(Char::digitToIntOrNull).joinToString("").takeIf { it.length == 6 }

        private var instance: CallSetup? = null

        @Synchronized
        fun get(context: Context) = instance ?: CallSetup(ThisPhone(context.applicationContext)).also { instance = it }
    }
}

/** What the owner has typed into the notification of [CallSetup]. In the manifest, so that it also arrives when the process is gone. */
class CodeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Web.attempt {
            val typed = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(CallSetup.CODE)
            CallSetup.get(context).answer(intent.getIntExtra(CallSetup.PORT, 0), "${typed ?: ""}")
        }
    }
}
