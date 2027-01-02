package dev.smsrelay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Handler
import android.os.IBinder

/** Runs as long as the phone is paired, so that Android keeps the process and its connection to the server alive. */
class SyncService : Service() {
    private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
    private var watches = emptyList<NetworkWatch>()
    private var lastStartId = 0

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // First of all: Android ends the whole process, Telegram included, if this comes too late.
        show()
        lastStartId = startId
        Web.attempt { watchNetworks() }
        Web.attempt { Web.get(this).serviceStarted(this) } ?: finish()
        Web.attempt { Calls.get(this).processStarted() }
        // Not sticky: after a crash Android would start it again at once, and a second crash silences the app. The alarm brings it back.
        return START_NOT_STICKY
    }

    /** Not stopSelf() without an id: if another start is on its way, that would end the process. */
    fun finish() = stopSelf(lastStartId)

    override fun onDestroy() {
        watches.forEach { watch -> Web.attempt { connectivity.unregisterNetworkCallback(watch) } }
        Web.attempt { Web.get(this).serviceGone(this) }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun watchNetworks() {
        if (watches.isNotEmpty()) return
        // What the app uses, and what lies below a VPN: when that changes, the first one says nothing.
        val used = NetworkWatch(connectivity.activeNetwork, false)
        val below = object : NetworkWatch(null, true) {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) =
                wayChanged(network, capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR))

            override fun onLost(network: Network) = wayChanged(null, false)
        }
        watches = listOf(used, below)
        connectivity.registerDefaultNetworkCallback(used)
        val noVpn = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
        connectivity.registerBestMatchingNetworkCallback(noVpn, below, Handler(mainLooper))
    }

    /** Sharing goes by what lies below a VPN. Android says what kind of network it is right after it is there, and then again all day long. */
    private fun wayChanged(network: Network?, mobile: Boolean) {
        Web.attempt { Sharing.get(this).networkChanged(network, mobile) }
    }

    /** Only another network than before is news. The capabilities change all day long. */
    private open inner class NetworkWatch(private var last: Network?, private var firstIsOld: Boolean) : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val news = network != last && !firstIsOld
            last = network
            firstIsOld = false
            if (news) Web.ifPaired(this@SyncService) { networkChanged() }
        }
    }

    /** Again when something in it is different, or when sharing has been switched: Android has to know what the service runs for. */
    fun show() {
        fun foreground(type: Int) = Web.attempt { startForeground(1, notification(), type) }
        val messages = ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        val both = messages or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        // If Android does not take the second one, the SMS must not suffer for it.
        if (Web.attempt { Settings(this).sharing } != true || foreground(both) == null) foreground(messages)
    }

    private fun notification(): Notification {
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel("web", "与网页保持连接", NotificationManager.IMPORTANCE_LOW))
        val sharing = Web.attempt { Sharing.get(this).notice }
        val builder = Notification.Builder(this, "web")
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setContentTitle(sharing ?: "正在与网页保持连接")
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
        if (sharing != null) {
            val intent = Intent(this, StopSharingReceiver::class.java).addFlags(Intent.FLAG_RECEIVER_FOREGROUND)
            val stop = PendingIntent.getBroadcast(this, 0, intent, PendingIntent.FLAG_IMMUTABLE)
            builder.addAction(Notification.Action.Builder(null, "停止", stop).build())
        }
        return builder.build()
    }
}
