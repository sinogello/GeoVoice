package dev.callbridge

import android.annotation.SuppressLint
import android.content.AttributionSource
import android.content.Context
import android.content.ContextWrapper
import android.media.AudioManager
import android.net.Uri
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.IInterface
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.telecom.TelecomManager
import android.telecom.VideoProfile
import android.telephony.SubscriptionInfo
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import java.lang.reflect.InvocationTargetException

private const val SHELL = "com.android.shell"

/**
 * Just enough of an app for AudioManager and WebRTC inside app_process, under the name of the shell package. What Android keeps from apps
 * is open to this process.
 */
@SuppressLint("PrivateApi", "DiscouragedPrivateApi", "SoonBlockedPrivateApi", "BlockedPrivateApi")
class ShellContext private constructor(system: Context) : ContextWrapper(system), DataPhone {
    // Made for this context, because the ones that the system hands out would speak in its own name.
    val audio by lazy { make(AudioManager::class.java) }
    private val telecom by lazy { make(TelecomManager::class.java) }
    // These two find no service without this. Here and not in [create], because the guard can do without it.
    private val modules by lazy { Class.forName("android.app.ActivityThread").getDeclaredMethod("initializeMainlineModules").invoke(null) }
    private val subscriptions by lazy { modules.let { make(SubscriptionManager::class.java) } }
    private val telephony by lazy { modules.let { make(TelephonyManager::class.java) } }

    private fun <T> make(type: Class<T>): T = type.getDeclaredConstructor(Context::class.java).apply { isAccessible = true }.newInstance(this)

    override fun getPackageName() = SHELL
    override fun getOpPackageName() = SHELL
    override fun getAttributionSource() = AttributionSource.Builder(Process.myUid()).setPackageName(SHELL).build()
    override fun getApplicationContext() = this
    override fun getSystemService(name: String): Any? = if (name == AUDIO_SERVICE) audio else super.getSystemService(name)

    /** Any call, even one that only rings. A call that is over does not count, although its end tone may still be playing. */
    @SuppressLint("MissingPermission")
    override fun inCall() = try { telecom.isInCall } catch (e: RuntimeException) { false }

    @Volatile private var redirected = false

    /**
     * See [ownMode]. Only ever on top of Telecom's own mode for a call: if that wants another one, there is a call in an app, which
     * needs the sound, and once the call is over, it is there for an end tone. Never given back without having been set: Android
     * waits for the change that such a request brings, for 3 s if there is none, and Telecom with it.
     */
    fun redirect(on: Boolean) {
        if (!on) {
            if (redirected) audio.mode = AudioManager.MODE_NORMAL
            redirected = false
        } else if (audio.mode == AudioManager.MODE_IN_CALL && inCall()) {
            redirected = true
            audio.mode = AudioManager.MODE_CALL_REDIRECT
        }
    }

    /** The audio mode as it would be without [redirect]: Telecom keeps the one for calls for as long as it has a call. */
    fun mode() = audio.mode.let {
        if (!redirected || it != AudioManager.MODE_CALL_REDIRECT) it
        else if (inCall()) AudioManager.MODE_IN_CALL else AudioManager.MODE_NORMAL
    }

    /**
     * Whether Telecom still wants its mode for calls, as it does for as long as an end tone plays. Under [redirect] only the dump
     * shows it. That takes 0.1 s, and to clean up after a call must not take much longer than the tone, even on a phone in trouble.
     */
    fun callModeWanted() =
        if (redirected) Shell.run("dumpsys", "audio", timeoutMs = 1_000)?.let { Dumps.callModeWanted(it.text) } == true
        else audio.mode == AudioManager.MODE_IN_CALL

    /** Does somebody talk in an app that Telecom does not know about? As long as the phone rings, only the dump shows its mode. */
    fun appTalks() = Shell.run("dumpsys", "audio", timeoutMs = 1_000)?.let { Dumps.appTalks(it.text) } == true

    /** An app rings too, and began first: to answer or to decline would hit that one. Only Telecom's own dump shows it. */
    fun appRingsFirst() = Shell.run("dumpsys", "telecom", timeoutMs = 1_000)?.let { Dumps.appInFront(it.text) } == true

    /** Telecom's accounts for the SIMs. Each is called like its subscription; without any SIM there is one for emergency calls, "E". */
    @SuppressLint("MissingPermission")
    private fun accounts() = telecom.callCapablePhoneAccounts.filter { it.componentName.packageName == "com.android.phone" }

    /** The SIMs that are in and can make calls. Throws if that cannot be read. */
    @SuppressLint("MissingPermission")
    fun sims(): List<Sim> {
        val ids = accounts().map { it.id }
        return checkNotNull(subscriptions.activeSubscriptionInfoList).filter { it.subscriptionId.toString() in ids }.map {
            Sim(
                it.subscriptionId, it.simSlotIndex, it.displayName?.toString().orEmpty().ifEmpty { "卡 ${it.simSlotIndex + 1}" },
                runCatching { number(it) }.getOrNull().orEmpty(),       // only there to be read by people
                it.countryIso.orEmpty().lowercase(),
            )
        }
    }

    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    private fun number(sim: SubscriptionInfo): String? =
        if (Build.VERSION.SDK_INT >= 33) subscriptions.getPhoneNumber(sim.subscriptionId) else sim.number

    /** Throws NoSuchElementException if the SIM is gone. Nothing comes back about what becomes of the call. */
    @SuppressLint("MissingPermission")
    fun placeCall(number: String, sim: Sim) {
        val account = accounts().first { it.id == sim.id.toString() }
        telecom.placeCall(Uri.parse("tel:$number"), Bundle().apply { putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, account) })
    }

    /** Answers the first call that rings, without a picture. Nothing comes back about what becomes of it. */
    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    fun acceptCall() = telecom.acceptRingingCall(VideoProfile.STATE_AUDIO_ONLY)

    /** For the calls that ring now, not for later ones. */
    @SuppressLint("MissingPermission")
    fun silenceRinger() = telecom.silenceRinger()

    /** Every SIM counts here, also one that cannot make calls. */
    @SuppressLint("MissingPermission")
    override fun activeSims() = checkNotNull(subscriptions.activeSubscriptionInfoList).map { it.subscriptionId }

    override fun dataSim() = modules.let { SubscriptionManager.getDefaultDataSubscriptionId() }

    @SuppressLint("MissingPermission")
    override fun dataOn(sim: Int) = telephony.createForSubscriptionId(sim).isDataEnabledForReason(TelephonyManager.DATA_ENABLED_REASON_USER)

    /** Both, and in this order: with the first one Android switches the data of all other SIMs off, and that of the new one not on. */
    @SuppressLint("MissingPermission")
    override fun useForData(sim: Int) {
        SubscriptionManager::class.java.getMethod("setDefaultDataSubId", Int::class.javaPrimitiveType).invoke(subscriptions, sim)
        telephony.createForSubscriptionId(sim).setDataEnabledForReason(TelephonyManager.DATA_ENABLED_REASON_USER, true)
        // Which one its owner last switched data on for. Some systems go back to that at the next restart, and then it is off for both.
        Shell.run("settings", "delete", "global", "user_preferred_data_sub", timeoutMs = 1_000)
    }

    private val activities by lazy { Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null) as IInterface }

    /** When the system's own process has ended, nothing works any more that this one has from it, not even once that is back. */
    fun onSystemDeath(then: () -> Unit) = activities.asBinder().linkToDeath(then, 0)

    /**
     * What the shell's own tool `content` does. It starts the app if need be, and waits for that for up to 20 s, but for the answer
     * without a limit. Throws if it does not get through. The same from Android 12 to 17.
     */
    fun callProvider(authority: String, method: String, extras: Bundle): Bundle? {
        val manager = Class.forName("android.app.IActivityManager")
        val text = String::class.java
        val int = Int::class.javaPrimitiveType
        val token = Binder()
        try {
            val holder = checkNotNull(
                manager.getMethod("getContentProviderExternal", text, int, IBinder::class.java, text)
                    .invoke(activities, authority, 0, token, "callbridge")
            )
            return Class.forName("android.content.IContentProvider")
                .getMethod("call", AttributionSource::class.java, text, text, text, Bundle::class.java)
                .invoke(holder.javaClass.getField("provider").get(holder), attributionSource, authority, method, null, extras) as Bundle?
        } catch (e: InvocationTargetException) {
            throw e.cause ?: e
        } finally {
            // Until then the system keeps the app's process as if somebody were looking at it.
            manager.getMethod("removeContentProviderExternalAsUser", text, IBinder::class.java, int).invoke(activities, authority, token, 0)
        }
    }

    /** Takes away what the system asks on the screen, whether wireless debugging is all right in this Wi-Fi among it. For Android that is no answer, so nothing is allowed. */
    fun closeSystemDialogs() {
        Class.forName("android.app.IActivityManager").getMethod("closeSystemDialogs", String::class.java).invoke(activities, "callbridge")
    }

    /** Null if it does not work. Keep the result: when it is collected, the phone may sleep again. */
    fun stayAwake(tag: String): PowerManager.WakeLock? = try {
        (getSystemService(POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "callbridge:$tag").apply { acquire() }
    } catch (e: Exception) {
        Log.line("唤醒锁用不了，手机休眠时可能掉线：${e.javaClass.simpleName}")
        null
    }

    companion object {
        /** Call once, from the main thread. */
        @Suppress("DEPRECATION")
        fun create(): ShellContext {
            Looper.prepareMainLooper()
            val type = Class.forName("android.app.ActivityThread")
            val thread = type.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
            type.getDeclaredField("sCurrentActivityThread").apply { isAccessible = true }.set(null, thread)
            type.getDeclaredField("mSystemThread").apply { isAccessible = true }.setBoolean(thread, true)
            return ShellContext(type.getDeclaredMethod("getSystemContext").invoke(thread) as Context)
        }
    }
}
