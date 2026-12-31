package dev.smsrelay

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony

class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent)?.filterNotNull().orEmpty()
        if (parts.isEmpty()) return

        val receivedAt = System.currentTimeMillis()
        val subId = SimInfo.subIdFromIntent(intent)
        val slot = SimInfo.slotFromIntent(intent)

        // A long SMS arrives as several parts in one broadcast; join them back per sender.
        parts.groupBy { it.displayOriginatingAddress ?: it.originatingAddress ?: "未知" }
            .forEach { (from, segments) ->
                val body = segments.joinToString("") { it.displayMessageBody.orEmpty() }
                handle(context, IncomingSms(from, body, receivedAt, subId, slot, segments.first().timestampMillis))
            }
    }

    companion object {
        /** Each step on its own, Telegram first: whatever goes wrong with one way, the SMS still takes the other. */
        fun handle(context: Context, sms: IncomingSms) {
            Web.attempt { Forwarder.enqueue(context, sms) }
            Web.ifPaired(context) { received(sms) }
            Web.ifPaired(context) { wake() }
        }
    }
}
