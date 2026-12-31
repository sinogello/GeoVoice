package dev.smsrelay

import android.content.Context

/**
 * Debug builds only: sends nothing, but answers like Android. The last digit of the number says how:
 * 1 generic failure (unclear), 2 no signal, 3 the second part fails, 4 no answer at all, 5 SmsManager throws, anything else is sent.
 */
class PhoneSms(private val context: Context) : Radio {
    override fun allowed() = true

    override fun lines() = SimInfo.lines(context)

    override fun split(sub: Int, text: String): List<String> = if (text.length <= 70) listOf(text) else text.chunked(67)

    override fun send(id: String, sub: Int, to: String, parts: List<String>) {
        val digit = to.last()
        check(digit != '5')
        if (digit == '4') return
        for (part in parts.indices) {
            val result = when (digit) {
                '1' -> 1
                '2' -> 4
                '3' -> if (part == 1) 4 else -1
                else -> -1
            }
            SmsResultReceiver.intent(context, id, part).send(result)
        }
    }
}
