package dev.smsrelay

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Debug builds only: inject a fake SMS from adb to exercise everything after the real SmsReceiver
 * (Telegram and the server). The formatted Telegram text is echoed back as the broadcast result:
 *
 *   adb shell "am broadcast -n sinogello.geovoice.debug/dev.smsrelay.DebugSmsReceiver --es from 95588 --es body '验证码 123456' --ei slot 0"
 */
class DebugSmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val sms = IncomingSms(
            from = intent.getStringExtra("from") ?: "10086",
            body = intent.getStringExtra("body") ?: "模拟短信",
            receivedAt = System.currentTimeMillis(),
            subId = intent.getIntExtra("sub", -1),
            slot = intent.getIntExtra("slot", -1),
            sentAt = System.currentTimeMillis(),
        )
        SmsReceiver.handle(context, sms)
        resultData = Forwarder.format(sms, SimInfo.describeRecipient(context, sms.subId, sms.slot))
    }
}
