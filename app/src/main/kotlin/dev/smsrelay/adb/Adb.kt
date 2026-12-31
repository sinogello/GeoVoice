package dev.smsrelay.adb

import android.net.ssl.SSLSockets
import java.io.IOException
import java.net.ConnectException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.SocketTimeoutException
import javax.net.ssl.SSLSocket

/** The phone does not know our key, or not any more. */
class NotPaired(cause: Throwable? = null) : IOException("not paired", cause)

/** The debugging service of this phone itself, on the ports that [AdbPorts] finds. All of it blocks. */
object Adb {
    private const val CONNECT_MS = 5_000
    private const val ANSWER_MS = 30_000

    /** Stays inside the phone, and goes past every VPN. */
    private val LOOPBACK = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))

    /** Has the phone accept [key] from now on. [code]: the six digits that it shows. [name]: what the phone calls us in its settings. */
    fun pair(port: Int, code: String, key: AdbKey, name: String) = socket(port).use { plain ->
        val tls = secure(plain, key)
        val exported = checkNotNull(SSLSockets.exportKeyingMaterial(tls, AdbPairing.LABEL, null, AdbPairing.EXPORTED_BYTES))
        AdbPairing(client = true, tls.inputStream, tls.outputStream, exported).exchange(code, byteArrayOf(AdbPairing.KEY) + key.publicKey(name))
    }

    /** Throws [NotPaired] if the phone does not know [key]. */
    fun connect(port: Int, key: AdbKey): AdbConnection {
        val plain = socket(port)
        try {
            return AdbConnection(plain.inputStream, plain.outputStream, plain) { secure(plain, key).let { it.inputStream to it.outputStream } }
        } catch (e: Exception) {
            plain.close()
            // The phone names the keys that it knows before it breaks off. With ours among them it was something else, which may pass.
            throw if (e is IOException && e !is SocketTimeoutException && key.isKnown == false) NotPaired(e) else e
        }
    }

    /** Whether it is what answers at [port]. */
    fun isThere(port: Int) = try {
        socket(port).use { plain ->
            plain.soTimeout = 1_000
            AdbConnection(plain.inputStream, plain.outputStream, plain) { throw Found() }
        }
        false
    } catch (_: Found) {
        true
    } catch (_: IOException) {
        false
    }

    private class Found : Exception()

    /** Some makers are said to let the service listen on the Wi-Fi only, and Google considers that too. Then it takes the phone's address there. */
    private fun socket(port: Int): Socket {
        val others = NetworkInterface.getNetworkInterfaces().asSequence().flatMap { it.inetAddresses.asSequence() }
        var refused: ConnectException? = null
        for (host in sequenceOf(LOOPBACK) + others.filter { it is Inet4Address && !it.isLoopbackAddress }) {
            try {
                return Socket().apply {
                    soTimeout = ANSWER_MS
                    tcpNoDelay = true
                    connect(InetSocketAddress(host, port), CONNECT_MS)
                }
            } catch (e: ConnectException) {
                refused = refused ?: e
            }
        }
        throw checkNotNull(refused)
    }

    private fun secure(plain: Socket, key: AdbKey) =
        (key.tls.socketFactory.createSocket(plain, "localhost", plain.port, true) as SSLSocket).apply { startHandshake() }
}
