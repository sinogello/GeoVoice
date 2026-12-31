package dev.smsrelay.adb

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdManager.DiscoveryListener
import android.net.nsd.NsdManager.ResolveListener
import android.net.nsd.NsdServiceInfo
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Finds the ports of this phone's own debugging service. They are others each time it is switched on, and no app may ask for them, but
 * Android announces them to the computers in the local network. That works with a VPN too.
 */
class AdbPorts(context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)

    /** The port for connections, or null if there is none within [ms]. Up to 5 s it only listens to what Android announces. Blocks. */
    fun connecting(ms: Long): Int? {
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(ms)
        val found = LinkedBlockingQueue<Int>()
        appearing(found::add).use {
            while (true) {
                val left = TimeUnit.NANOSECONDS.toMillis(end - System.nanoTime())
                found.poll(left.coerceAtMost(5_000), TimeUnit.MILLISECONDS)?.let { return it }
                if (left <= 5_000) return null
                scan()?.let { return it }
            }
        }
    }

    /** Calls [found] with the port for connections when Android announces one. From some thread, until the result is closed. */
    fun appearing(found: (Int) -> Unit): AutoCloseable = Watch("_adb-tls-connect._tcp", Adb::isThere) { port -> port?.let(found) }

    /**
     * Calls [changed] with the port whenever the phone shows a code for pairing, and with null when it does not any more. From some thread,
     * until the result is closed.
     */
    fun pairing(changed: (Int?) -> Unit): AutoCloseable = Watch("_adb-tls-pairing._tcp", ::isTaken, changed)

    private inner class Watch(type: String, private val isThere: (Int) -> Boolean, private val changed: (Int?) -> Unit) : DiscoveryListener, AutoCloseable {
        private val worker = ScheduledThreadPoolExecutor(1, ThreadPoolExecutor.DiscardPolicy()) // everything below runs on it
        private val known = HashSet<String>()
        private val waiting = ArrayDeque<NsdServiceInfo>() // Android resolves one at a time
        private var ours: String? = null
        private var closed = false

        init {
            nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, this)
        }

        override fun onServiceFound(info: NsdServiceInfo) = worker.execute {
            known += info.serviceName
            resolve(info)
        }

        override fun onServiceLost(info: NsdServiceInfo) = worker.execute {
            known -= info.serviceName
            if (info.serviceName == ours) tell(null, null)
        }

        private fun resolve(info: NsdServiceInfo) {
            waiting += info
            if (waiting.size == 1) next()
        }

        @Suppress("DEPRECATION") // what replaces it is not there before Android 14
        private fun next() {
            val info = waiting.firstOrNull() ?: return
            nsd.resolveService(info, object : ResolveListener {
                override fun onServiceResolved(info: NsdServiceInfo) = worker.execute { done(info) }
                override fun onResolveFailed(info: NsdServiceInfo, error: Int) = worker.execute { done(null) }
            })
        }

        @Suppress("DEPRECATION")
        private fun done(answer: NsdServiceInfo?) {
            val asked = waiting.removeFirst()
            next()
            // There may be other phones in this network that are being debugged.
            if (answer != null && runCatching { NetworkInterface.getByInetAddress(answer.host) }.getOrNull() == null) return
            if (answer != null && isThere(answer.port)) return tell(asked.serviceName, answer.port)
            // At first Android still knows the port of last time, and it does not say when it has heard of the new one.
            worker.schedule({ if (asked.serviceName in known) resolve(asked) }, 300, TimeUnit.MILLISECONDS)
        }

        private fun tell(name: String?, port: Int?) = synchronized(this) {
            ours = name
            if (!closed) changed(port)
        }

        override fun close() {
            synchronized(this) { closed = true }
            runCatching { nsd.stopServiceDiscovery(this) }
            worker.shutdown()
        }

        override fun onDiscoveryStarted(type: String) = Unit
        override fun onDiscoveryStopped(type: String) = Unit
        override fun onStartDiscoveryFailed(type: String, error: Int) = Unit
        override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
    }

    /** Tries all of them, for networks that hold back such announcements. */
    private fun scan() = PORTS.filter(::isTaken).firstOrNull(Adb::isThere)

    /** Whether somebody listens there. Without a connection: the service for pairing would take that for a wrong code. */
    private fun isTaken(port: Int) = runCatching { ServerSocket().use { it.bind(InetSocketAddress(port), 1) } }.isFailure

    private companion object {
        val PORTS = 30000..60999 // where Linux takes free ports from
    }
}
