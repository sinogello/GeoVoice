package dev.smsrelay

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.telephony.SmsManager
import android.telephony.SubscriptionManager

/** Sends real SMS. The debug build has another class of this name that does not. */
class PhoneSms(private val context: Context) : Radio {
    override fun allowed() = SimInfo.granted(context, Manifest.permission.SEND_SMS)

    override fun lines() = SimInfo.lines(context)

    override fun split(sub: Int, text: String): List<String> = manager(sub).divideMessage(text)

    @SuppressLint("MissingPermission") // Sender has checked both; without them this throws, and nothing goes out
    override fun send(id: String, sub: Int, to: String, parts: List<String>) {
        // For a SIM that is not in the phone any more Android would send through the other one, without an error.
        check(context.getSystemService(SubscriptionManager::class.java).isActiveSubscriptionId(sub))
        val results = parts.indices.map { SmsResultReceiver.intent(context, id, it) }
        manager(sub).sendMultipartTextMessage(to, null, ArrayList(parts), ArrayList(results), null)
    }

    private fun manager(sub: Int): SmsManager = context.getSystemService(SmsManager::class.java).createForSubscriptionId(sub)
}
