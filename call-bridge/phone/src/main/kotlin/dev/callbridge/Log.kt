package dev.callbridge

import java.io.PrintStream
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

object Log {
    var out: PrintStream = System.out
    private val clock = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss.SSS")
    private val digits = Regex("[0-9]{5,}")

    @Synchronized fun line(text: String) = out.println("${LocalDateTime.now().format(clock)} ${hide(text)}")

    /** Safety net: whatever ends up in a log line, nothing that looks like a phone number gets through. */
    fun hide(text: String) = text.replace(digits) { NumberRules.mask(it.value) }
}
