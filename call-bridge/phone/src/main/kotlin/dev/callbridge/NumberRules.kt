package dev.callbridge

/** The same rules as the server's numbers.js. */
object NumberRules {
    private val emergency = setOf("110", "112", "119", "120", "122", "911", "999", "000", "995", "12110", "12395")
    private val filler = Regex("""[\s\p{Z}\p{Cf}\p{Pd}\p{Ps}\p{Pe}]""")
    // Not \d: Android's regex engine lets it match the digits of every script.
    private val valid = Regex("""\+?[0-9]{3,20}""")
    private val plain = Regex("""\+?[0-9]+""")
    private val china = Regex("^(00)?86")
    private val chinaMobile = Regex("1[3-9][0-9]{9}")

    fun clean(raw: String) = raw.replace(filler, "")

    /** Who calls, as the server is told. Not everybody has a number: a name or an address stays as it is. */
    fun caller(raw: String) = (clean(raw).takeIf(plain::matches) ?: raw).take(50)

    /** What to dial for a cleaned number on a SIM from [country]. From Hong Kong a mainland mobile number needs its country code. */
    fun dialled(number: String, country: String?) = if (country == "hk" && chinaMobile.matches(number)) "+86$number" else number

    /** Why a cleaned number must not be dialled, or null if it may. */
    fun refusal(number: String): String? {
        if (!valid.matches(number)) return "bad_number"
        val digits = number.removePrefix("+")
        return if (digits in emergency || digits.replace(china, "") in emergency) "emergency_number" else null
    }

    fun mask(number: String) = "*".repeat((number.length - 2).coerceAtLeast(0)) + number.takeLast(2)
}
