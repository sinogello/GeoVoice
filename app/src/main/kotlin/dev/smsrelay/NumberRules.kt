package dev.smsrelay

/** The same rules as the server's numbers.js and the NumberRules of the call daemon. */
object NumberRules {
    private val emergency = setOf("110", "112", "119", "120", "122", "911", "999", "000", "995", "12110", "12395")
    private val filler = Regex("""[\s\p{Z}\p{Cf}\p{Pd}\p{Ps}\p{Pe}]""")
    // Not \d: Android's regex engine lets it match the digits of every script.
    private val valid = Regex("""\+?[0-9]{3,20}""")
    private val china = Regex("^(00)?86")

    fun clean(raw: String) = raw.replace(filler, "")

    /** Why nothing must be sent to a cleaned number, or null if it may. */
    fun refusal(number: String): String? {
        if (!valid.matches(number)) return "bad_number"
        val digits = number.removePrefix("+")
        return if (digits in emergency || digits.replace(china, "") in emergency) "emergency_number" else null
    }

    /** Android would ask on the phone's own screen before it sends to this number, and nobody is there to answer. */
    fun isShort(number: String, country: String) =
        if (country == "cn") number.startsWith("1066") else number.removePrefix("+").length <= 5
}
