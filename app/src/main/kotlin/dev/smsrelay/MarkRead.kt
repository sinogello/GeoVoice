package dev.smsrelay

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.res.Resources
import android.os.SystemClock
import android.provider.Telephony
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat

/**
 * Exists so [MarkRead] can see the SMS app's notifications. It reacts to nothing by itself: posted
 * notifications are ignored until a forwarded SMS has to be marked as read.
 */
class SmsNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        instance = this
    }

    override fun onListenerDisconnected() {
        instance = null
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    companion object {
        @Volatile
        var instance: SmsNotificationListener? = null
            private set
    }
}

/**
 * Marks a forwarded SMS as read. Only the default SMS app may change the read flag, so this presses
 * the "mark as read" button on that app's own notification instead.
 */
object MarkRead {
    private const val WAIT_MS = 8_000L
    private const val POLL_MS = 400L

    // The notification is posted around the time of our broadcast, a little before or after it.
    private const val EARLY_MS = 10_000L
    private const val LATE_MS = 60_000L

    private const val SNIPPET_CHARS = 40
    private val labels = setOf("标记为已读", "标为已读", "设为已读", "Mark as read", "Mark read")

    fun component(context: Context) = ComponentName(context, SmsNotificationListener::class.java)

    fun hasAccess(context: Context): Boolean =
        context.getSystemService(NotificationManager::class.java).isNotificationListenerAccessGranted(component(context))

    /** What [mark] needs to recognise the SMS in a notification; short enough for WorkManager's input data. */
    fun snippet(body: String): String = normalize(body).take(SNIPPET_CHARS)

    // An SMS goes two ways, Telegram and the server. The slower one finds the notification gone, and that is no failure.
    private val marked = ArrayDeque<Pair<String, Long>>()

    private fun isMarked(sms: Pair<String, Long>) = synchronized(marked) { sms in marked }

    private fun remember(sms: Pair<String, Long>) = synchronized(marked) {
        marked.addLast(sms)
        if (marked.size > 100) marked.removeFirst()
    }

    /** Blocks for up to [WAIT_MS]. Returns null once marked, otherwise the reason it wasn't. */
    fun mark(context: Context, snippet: String, receivedAt: Long): String? {
        if (!hasAccess(context)) return "没有通知使用权"
        val smsApp = Telephony.Sms.getDefaultSmsPackage(context) ?: return "没有默认短信 App"
        if (SmsNotificationListener.instance == null) {
            NotificationListenerService.requestRebind(component(context))
        }
        val deadline = SystemClock.elapsedRealtime() + WAIT_MS
        while (true) {
            if (isMarked(snippet to receivedAt)) return null
            val listener = SmsNotificationListener.instance
            val found = listener?.activeNotifications.orEmpty()
                .filter { it.packageName == smsApp && it.postTime >= receivedAt - EARLY_MS }
                .let { pick(it, snippet, receivedAt) }
            if (found != null) {
                val action = readAction(found.notification) ?: return "短信通知上没有「标记为已读」按钮"
                return try {
                    action.send()
                    remember(snippet to receivedAt)
                    null
                } catch (_: PendingIntent.CanceledException) {
                    "短信通知已失效"
                }
            }
            if (SystemClock.elapsedRealtime() >= deadline) {
                return if (listener == null) "通知监听服务没有连上" else "没找到这条短信的通知"
            }
            Thread.sleep(POLL_MS)
        }
    }

    private fun pick(candidates: List<StatusBarNotification>, snippet: String, receivedAt: Long): StatusBarNotification? {
        val messages = candidates.filter { it.notification.flags and Notification.FLAG_GROUP_SUMMARY == 0 }
        messages.firstOrNull { sbn -> texts(sbn.notification).any { matches(it, snippet) } }?.let { return it }
        // Android hides the text of verification codes from listeners but keeps the buttons. Without
        // text to compare, act only when a single hidden notification fits the time.
        return messages
            .filter { it.postTime <= receivedAt + LATE_MS && isRedacted(it.notification) }
            .singleOrNull()
    }

    private fun matches(text: String, snippet: String): Boolean =
        // Very short messages ("1", "好") would match inside unrelated text.
        snippet.isNotEmpty() && (text == snippet || (snippet.length >= 10 && snippet in text))

    private fun texts(n: Notification): List<String> {
        val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n)
        val lines = n.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES).orEmpty().toList()
        return (
            listOf(n.extras.getCharSequence(Notification.EXTRA_TEXT), n.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)) +
                lines + style?.messages.orEmpty().map { it.text }
            ).filterNotNull().map { normalize(it.toString()) }
    }

    private fun isRedacted(n: Notification): Boolean {
        val res = Resources.getSystem()
        val id = res.getIdentifier("redacted_notification_message", "string", "android")
        return id != 0 && normalize(res.getString(id)) in texts(n)
    }

    private fun readAction(n: Notification): PendingIntent? {
        val markAsRead = Notification.Action.SEMANTIC_ACTION_MARK_AS_READ
        val actions = n.actions.orEmpty()
        return actions.firstOrNull { it.semanticAction == markAsRead }?.actionIntent
            // Buttons meant for Android Auto, not shown on the phone.
            ?: NotificationCompat.getInvisibleActions(n).firstOrNull { it.semanticAction == markAsRead }?.actionIntent
            ?: actions.firstOrNull { it.title?.toString()?.trim() in labels }?.actionIntent
    }

    private fun normalize(s: String) = s.trim().replace(Regex("\\s+"), " ")
}
