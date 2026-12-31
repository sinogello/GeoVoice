package dev.smsrelay

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

data class IncomingSms(
    val from: String,
    val body: String,
    val receivedAt: Long,
    /** Subscription id from the broadcast, or -1 if the system didn't say. */
    val subId: Int,
    /** 0-based SIM slot from the broadcast, or -1 if the system didn't say. */
    val slot: Int,
    /** When it was sent, by the clock of the network. */
    val sentAt: Long? = null,
)

object Forwarder {
    // WorkManager input data is capped at 10 KB; 3000 CJK chars is ~9 KB in UTF-8.
    private const val MAX_TEXT_CHARS = 3000

    /** Rule under every message, so consecutive ones are easy to tell apart in the chat. */
    private const val END_RULE = "\n=================="
    private val timeFormat = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")

    /** Queues one SMS for delivery to Telegram, unless that is switched off. */
    fun enqueue(context: Context, sms: IncomingSms) {
        if (!Settings(context).enabled) return
        val text = format(sms, SimInfo.describeRecipient(context, sms.subId, sms.slot))
        val request = OneTimeWorkRequest.Builder(ForwardWorker::class.java)
            .setInputData(
                Data.Builder()
                    .putString(ForwardWorker.KEY_TEXT, text)
                    .putString(ForwardWorker.KEY_FROM, sms.from)
                    .putString(ForwardWorker.KEY_SNIPPET, MarkRead.snippet(sms.body))
                    .putLong(ForwardWorker.KEY_RECEIVED_AT, sms.receivedAt)
                    .build()
            )
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .addTag(ForwardWorker.TAG)
            .build()
        ForwardLog.add(context, request.id.toString(), sms.from, "排队中")
        WorkManager.getInstance(context).enqueue(request)
    }

    fun format(sms: IncomingSms, recipient: String): String {
        val time = Instant.ofEpochMilli(sms.receivedAt).atZone(ZoneId.systemDefault()).format(timeFormat)
        val text = buildString {
            append("📩 新短信\n")
            append("发件人：").append(sms.from).append('\n')
            append("时间：").append(time).append('\n')
            append("收件号码：").append(recipient).append('\n')
            append("──────────\n")
            append(sms.body.trimEnd())
        }
        val capped = if (text.length > MAX_TEXT_CHARS) text.take(MAX_TEXT_CHARS) + "…（内容过长，已截断）" else text
        return capped + END_RULE
    }
}
