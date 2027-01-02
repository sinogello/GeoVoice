package dev.smsrelay

/** How it is with calls on this phone, for the screen and for the server. */
sealed interface CallState {
    /** Why the call program does not run, for the server: `problems` in PROTOCOL.md. Null: it does, or is just being started. */
    val word: String? get() = null

    /** The owner has not switched them on. */
    data object Off : CallState {
        override val word get() = "calls_off"
    }

    data object Starting : CallState

    /**
     * The call program runs. [problem]: why it is not connected to the server, in words for the owner. Null: calls work. [asks]: after the next restart
     * the phone is going to ask again whether wireless debugging is all right in this Wi-Fi, because the owner has not allowed it for good.
     */
    data class Running(val problem: String?, val asks: Boolean = false) : CallState

    /** The call program runs, and the phone asks that now, because the owner wants to make up for it. */
    data object Asking : CallState

    /** It does not run, and [detail] is what there is to say about that besides [trouble]. */
    data class Down(val trouble: Trouble, val detail: String? = null) : CallState {
        override val word get() = trouble.word
    }
}

/** Why the call program could not be started. [word] tells it to the server: `problems` in PROTOCOL.md. */
enum class Trouble(val word: String) {
    /** Without it there is no wireless debugging. Once the program runs it does without. */
    NO_WIFI("calls_wifi"),

    /** Wireless debugging is off, and the phone does not let the app switch it on. */
    DEBUGGING_OFF("calls_debugging"),

    /**
     * The phone's debugging service is not to be found although wireless debugging has been switched on. Most likely the phone does not know
     * this Wi-Fi yet, and is asking the owner whether it may be used there.
     */
    NO_PORT("calls_debugging"),

    /** It has run before, and since then the owner has switched USB debugging off. They may have had a reason, so the app leaves it. */
    SWITCHED_OFF("calls_debugging"),

    /** The phone does not know the app's key, or not any more. */
    NOT_PAIRED("calls_pair"),

    /** There is a call that the program has to end first. */
    BUSY("calls_failed"),

    FAILED("calls_failed"),
}
