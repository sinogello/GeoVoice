package dev.smsrelay.share

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.TelephonyNetworkSpecifier
import android.provider.Settings
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import java.io.Closeable
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.Socket
import java.net.SocketException

/** One of Android's networks. */
open class AndroidWay(private val network: Network, private val connectivity: ConnectivityManager) : Way {
    override fun socket() = Socket(Proxy.NO_PROXY).bound(network::bindSocket) // one without this asks the proxy script of the Wi-Fi where to go

    override fun datagrams() = DatagramSocket().bound(network::bindSocket)

    private fun <S : Closeable> S.bound(bind: (S) -> Unit): S {
        try {
            bind(this)
        } catch (e: Throwable) {
            close()
            // Android says EPERM for a network that is gone as well, and that has nothing to do with a VPN.
            if (connectivity.getNetworkCapabilities(network) == null) throw SocketException("no such network")
            throw e
        }
        return this
    }

    override fun find(host: String) = network.getAllByName(host).toList()
}

/**
 * The mobile network, which Android has beside the Wi-Fi for as long as an app asks for it. Every app may do that and bind a socket to it: it takes
 * no root, nothing from the shell, and only a permission that is given without a question.
 */
class MobileNetwork(private val context: Context, private val connectivity: ConnectivityManager) {
    /** See [Phone.mobileOff]. */
    fun isOff(): Boolean {
        val sim = SubscriptionManager.getDefaultDataSubscriptionId()
        if (sim == SubscriptionManager.INVALID_SUBSCRIPTION_ID) return true
        if (Settings.Global.getInt(context.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0) return true
        return try {
            !context.getSystemService(TelephonyManager::class.java).createForSubscriptionId(sim).isDataEnabled
        } catch (_: SecurityException) {
            false // who is not told has to try
        }
    }

    /** See [Phone.mobile]. Without a time limit: when that is over Android forgets the request. */
    fun request(changed: (Mobile?) -> Unit): AutoCloseable {
        val watch = Watch(connectivity, changed)
        val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build()
        connectivity.requestNetwork(request, watch)
        return AutoCloseable { runCatching { connectivity.unregisterNetworkCallback(watch) } }
    }

    /** Android calls it on one thread. In here it must not be asked for anything: the answer could be older than the call. */
    private class Watch(private val connectivity: ConnectivityManager, private val changed: (Mobile?) -> Unit) : ConnectivityManager.NetworkCallback() {
        private var mobile: AndroidMobile? = null

        override fun onAvailable(network: Network) {
            mobile = AndroidMobile(network, connectivity) // the rest of what there is to know about it comes right after this
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val mobile = mobile?.takeIf { it.network == network } ?: return
            val first = mobile.capabilities == null
            val before = mobile.roaming
            mobile.capabilities = capabilities
            if (mobile.link != null && (first || mobile.roaming != before)) changed(mobile) // the rest of them changes all day long
        }

        override fun onLinkPropertiesChanged(network: Network, link: LinkProperties) {
            val mobile = mobile?.takeIf { it.network == network } ?: return
            mobile.link = link
            if (mobile.capabilities != null) changed(mobile)
        }

        override fun onLost(network: Network) {
            if (mobile?.network != network) return // there is another one already
            mobile = null
            changed(null)
        }

        override fun onUnavailable() = changed(null)
    }

    private class AndroidMobile(val network: Network, connectivity: ConnectivityManager) : AndroidWay(network, connectivity), Mobile {
        @Volatile var capabilities: NetworkCapabilities? = null
        @Volatile var link: LinkProperties? = null

        override val sim get() = (capabilities?.networkSpecifier as? TelephonyNetworkSpecifier)?.subscriptionId
        override val roaming get() = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING) != true
        override val suspended get() = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED) == false
        override val nat64 get() = link?.nat64Prefix?.rawAddress?.copyOf(12)

        override fun carries(socket: Socket) = isHere(socket.localAddress)

        override fun carries(address: InetAddress) = datagrams().use {
            it.connect(address, 9) // sends nothing. But now it has the address from which it would send something there, or none if there is no way
            isHere(it.localAddress)
        }

        private fun isHere(local: InetAddress?): Boolean {
            val name = link?.interfaceName ?: return false
            // If the carrier has nothing but IPv6, Android makes IPv4 of it on an interface of its own.
            return local != null && NetworkInterface.getByInetAddress(local)?.name in listOf(name, "v4-$name")
        }
    }
}
