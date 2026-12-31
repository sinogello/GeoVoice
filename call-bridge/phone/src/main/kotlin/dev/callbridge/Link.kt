package dev.callbridge

/**
 * How the app and the call program find each other. The program runs as the shell user, where the app cannot look for it. So it is the program that comes:
 * it calls [HELLO] of the app's provider, which starts the app if it does not run. Then each side has a Binder of the other, and hears when that one dies.
 */
object Link {
    const val HELLO = "hello"

    /** What the program brings: an [IProgram]. */
    const val PROGRAM = "program"

    // What it gets. An empty Bundle: it is not wanted (any more), and ends.
    /** A Binder that lives as long as the app's process. */
    const val APP = "app"
    /** Where the app is installed now. If the program runs from another place, there has been an update, and it has to start again. */
    const val APK = "apk"
    /** Of the owner's server, and the phone's token there. */
    const val ADDRESS = "address"
    const val TOKEN = "token"

    fun authority(appId: String) = "$appId.calls"

    const val DIR = "/data/local/tmp/callbridge"

    /**
     * For the phone's shell: takes calls.sh out of the app's APK and has it do [verb], see there. Under a name of its own at first, because
     * somebody else may be doing the same. phone.sh has the same line.
     */
    fun command(verb: String, appId: String) =
        "mkdir -p $DIR && chmod 700 $DIR && unzip -p \"$(pm path $appId | sed -n '1s/^package://p')\" assets/calls.sh >$DIR/calls.$$ </dev/null && " +
            "mv -f $DIR/calls.$$ $DIR/calls.sh && sh $DIR/calls.sh $verb $appId"
}
