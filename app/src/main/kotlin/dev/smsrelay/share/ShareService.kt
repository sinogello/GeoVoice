package dev.smsrelay.share

import android.app.Service
import android.content.Intent
import android.net.ConnectivityManager
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.os.RemoteException
import android.os.SystemClock
import android.telephony.SubscriptionManager
import android.util.Log

/** Runs in the process `:share` for as long as the main one is bound to it, and does there what that one orders. */
class ShareService : Service() {
    @Volatile private var listener: IShareListener? = null
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private val engine by lazy { Engine(AndroidPhone()) }

    private val share = object : IShare.Stub() {
        override fun order(order: Bundle, listener: IShareListener) {
            try {
                val wanted = Order.of(order)
                this@ShareService.listener = listener
                engine.order(wanted, wanted.server?.let { AndroidWay(it, connectivity) })
            } catch (e: Throwable) {
                Log.w(TAG, e.javaClass.name) // it would end this process
            }
        }

        override fun stop() = engine.stop()
    }

    override fun onBind(intent: Intent): IBinder = share

    /** The main process has let go, or is gone. */
    override fun onUnbind(intent: Intent): Boolean {
        engine.stop()
        return false
    }

    override fun onDestroy() {
        engine.close()
        super.onDestroy()
    }

    private inner class AndroidPhone : Phone {
        private val network = MobileNetwork(this@ShareService, connectivity)
        private val lock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "$packageName:share")
            .apply { setReferenceCounted(false) }

        override fun now() = SystemClock.elapsedRealtime()
        override fun mobileOff() = network.isOff()
        override fun mobile(changed: (Mobile?) -> Unit) = network.request(changed)
        override fun sim() = SubscriptionManager.getActiveDataSubscriptionId()
        override fun stayAwake(on: Boolean) = if (on) lock.acquire(60_000) else lock.release()

        override fun report(report: Report) {
            try {
                listener?.changed(report.bundle())
            } catch (_: RemoteException) {
                engine.stop() // the main process is gone
            }
        }

        override fun log(text: String) {
            Log.i(TAG, text)
        }
    }

    private companion object {
        const val TAG = "share"
    }
}
