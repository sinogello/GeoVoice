package dev.smsrelay

import android.Manifest
import android.app.AppOpsManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.provider.Settings.Global
import org.json.JSONArray
import org.json.JSONObject

/** What the server is told about this phone with every request: `phone` in PROTOCOL.md. */
object PhoneInfo {
    fun json(context: Context): JSONObject {
        val lines = SimInfo.lines(context)
            // Shortly after a restart Android does not know the SIMs yet. The server keeps what it has.
            ?.takeUnless { it.isEmpty() && SystemClock.elapsedRealtime() < 3 * 60_000 }
        return JSONObject()
            // The name in the system settings: a model like 22127RK46C tells the owner nothing.
            .put("model", Global.getString(context.contentResolver, Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL)
            .put("version", BuildConfig.VERSION_NAME)
            .put("canSend", PhoneSms(context).allowed())
            .put("problems", JSONArray(problems(context)))
            .put("telegram", Settings(context).telegramOn ?: JSONObject.NULL)
            .put("lines", if (lines == null) JSONObject.NULL else JSONArray(lines.map(::line)))
            .put("share", Web.attempt { Sharing.get(context).json() }) // without it this is a phone that cannot share, and the rest goes on
    }

    private fun line(line: Line) = JSONObject().put("sub", line.sub).put("slot", line.slot).put("carrier", line.carrier)
        .put("name", line.name).put("number", line.number).put("country", line.country)

    private fun problems(context: Context): List<String> {
        val settings = Settings(context)
        val now = System.currentTimeMillis()
        return listOfNotNull(
            "no_receive".takeUnless { SimInfo.granted(context, Manifest.permission.RECEIVE_SMS) },
            "no_send".takeUnless { PhoneSms(context).allowed() },
            "no_phone".takeUnless { SimInfo.granted(context, Manifest.permission.READ_PHONE_STATE) },
            "battery".takeUnless { batteryExempt(context) },
            "otp".takeIf { getsAllCodes(context) == false },
            "telegram".takeIf { settings.telegramOn == true && ForwardLog.failing(ForwardLog.entries(context), now) },
            "crashed".takeIf { now - settings.crashedAt in 0 until 24 * 3_600_000L },
            when (val calls = Calls.get(context).state) {
                CallState.Off -> "calls_off"
                is CallState.Down -> calls.trouble.word
                CallState.Starting, CallState.Asking, is CallState.Running -> null
            },
        )
    }

    fun batteryExempt(context: Context) =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

    /** False: Android 17 keeps SMS with codes in two formats from this app. Null: this Android knows no such thing. */
    @Suppress("DEPRECATION")
    fun getsAllCodes(context: Context): Boolean? {
        if (Build.VERSION.SDK_INT < 37) return null
        return try {
            context.getSystemService(AppOpsManager::class.java)
                .unsafeCheckOpNoThrow("android:read_otp_sms", Process.myUid(), context.packageName) == AppOpsManager.MODE_ALLOWED
        } catch (_: IllegalArgumentException) {
            null
        }
    }
}
