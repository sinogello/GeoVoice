package dev.smsrelay

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters

/** The alarm of [Loop], a restart of the phone, an update of the app. */
class WakeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Web.ifPaired(context) { onAlarm() }
}

/** What has become of one part of an SMS from the page. In the manifest, so that it also arrives when the process is gone. */
class SmsResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = Web.ifPaired(context) {
        val (id, part) = intent.data?.pathSegments ?: return@ifPaired
        if (resultCode != RESULT_SENT) Log.i("smsrelay", "part $part: result $resultCode, network ${intent.getIntExtra("errorCode", 0)}")
        result(id, part.toInt(), resultCode)
    }

    companion object {
        private const val RESULT_SENT = -1

        /** Id and part are in the address, because extras do not tell two PendingIntents apart. Mutable: the phone adds `errorCode`. */
        fun intent(context: Context, id: String, part: Int): PendingIntent = PendingIntent.getBroadcast(
            context, 0,
            Intent(context, SmsResultReceiver::class.java)
                .setData(Uri.Builder().scheme("smsrelay").authority("sms").appendPath(id).appendPath("$part").build()),
            PendingIntent.FLAG_MUTABLE,
        )
    }
}

/** Looks after the service, in case the alarm is gone too. */
class HourlyWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        Web.ifPaired(applicationContext) { hourly() }
        return Result.success()
    }
}

/** After calls have been switched off, see [Calls.restore]. */
class RestoreWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        Web.attempt { Calls.get(applicationContext).restore() }
        return Result.success()
    }
}
