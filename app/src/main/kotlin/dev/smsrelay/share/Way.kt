package dev.smsrelay.share

import java.io.Closeable
import java.io.IOException
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.Semaphore

/** A network of the phone. What is asked of it goes through this one and no other, or it fails. */
interface Way {
    /** A new socket, bound to this network. If that fails there is none: nobody can get hold of one that is not bound. */
    fun socket(): Socket

    /** The same for UDP. */
    fun datagrams(): DatagramSocket

    /** Looks a name up on this network. That can take a minute, and nothing interrupts it. */
    fun find(host: String): List<InetAddress>
}

/** The mobile network that Android has given us. When it gives us another one, that is another object. */
interface Mobile : Way {
    /** The subscription id of the SIM that it belongs to. Null: Android does not say. */
    val sim: Int?
    val roaming: Boolean

    /** It is there, but for the time being nothing goes through it: there is no signal, or a call with which the SIM can have no data. */
    val suspended: Boolean

    /** The 12 bytes that the carrier puts before an IPv4 address to make an IPv6 one of it. Null: it does no such thing. */
    val nat64: ByteArray?

    /** Whether this connected socket goes through the interface of this network. */
    fun carries(socket: Socket): Boolean

    /** Whether what [datagrams] sends there would do so. */
    fun carries(address: InetAddress): Boolean
}

/** A socket could not be bound to its network, or does not go through it. Then that is the end of it. */
class NotBound(why: Throwable? = null) : IOException("not bound", why)

/** The owner's devices must not get there through the phone. */
class NotAllowed : IOException("not allowed")

/** Android tells only in words what was wrong: "Binding socket to network 100 failed: EPERM (Operation not permitted)". */
fun Throwable?.says(error: String) = generateSequence(this) { it.cause }.take(10).any { error in it.message.orEmpty() }

/** All that one connection has open. Once this is closed nothing can be opened any more: who comes back late from a lookup learns it here. */
class Sockets : Closeable {
    private val open = ArrayList<Closeable>()
    private var closed = false

    @Synchronized
    fun add(socket: Closeable) {
        open += socket
        if (closed) {
            close()
            throw SocketException("closed")
        }
    }

    /** At once, and from any thread. Whoever hangs in one of them gets an exception. */
    @Synchronized
    override fun close() {
        closed = true
        open.forEach { runCatching { it.close() } }
        open.clear()
    }
}

/**
 * A connection over this network. Tries all addresses of [host] that [may] be used, each with a socket of its own and for [each] ms at most, the
 * last one for what is left of [ms].
 */
fun Way.connect(
    host: String, port: Int, ms: Long, each: Long, sockets: Sockets, find: (String) -> List<InetAddress> = ::find, may: (InetAddress) -> Boolean = { true },
): Socket {
    val end = System.nanoTime() + ms * 1_000_000
    // Before the lookup: if this network is gone, or not for us, Android looks the name up on another one and says nothing. Binding fails then.
    var socket = bound(sockets, ::socket)
    val found = try {
        find(host)
    } catch (e: SecurityException) {
        throw NotBound(e)
    }
    if (found.isEmpty()) throw UnknownHostException()
    val addresses = found.filter(may).ifEmpty { throw NotAllowed() }
    for ((i, address) in addresses.withIndex()) {
        val last = i == addresses.lastIndex
        val left = (end - System.nanoTime()) / 1_000_000
        if (left <= 0) break
        try {
            socket.connect(InetSocketAddress(address, port), (if (last) left else minOf(left, each)).toInt())
            return socket
        } catch (e: IOException) {
            if (last) throw e
            socket.close()
            socket = bound(sockets, ::socket)
        }
    }
    throw SocketTimeoutException()
}

/** One that [make] binds to its network. */
fun <S : Closeable> bound(sockets: Sockets, make: () -> S): S {
    val socket = try {
        make()
    } catch (e: Exception) {
        throw NotBound(e)
    }
    sockets.add(socket)
    return socket
}

/**
 * Android lets the whole app have 256 lookups at a time, and refuses the rest. If the mobile network does not answer, one of them can take 45 s. So
 * the sites do not get them all: the SMS need some as well, on their way to Telegram and to the server.
 */
private val lookups = Semaphore(192)

/** Does not wait for its turn: in the meantime the network could go, and then the name would be looked up on another one. */
fun Way.findForSite(host: String): List<InetAddress> {
    if (!lookups.tryAcquire()) throw SocketTimeoutException()
    return try {
        find(host)
    } finally {
        lookups.release()
    }
}

/** Connects to a site. See "To a site" in PROTOCOL.md: these steps, in this order, and no others. */
fun Mobile.site(host: String, port: Int, ms: Long, each: Long, sockets: Sockets): Socket {
    if (!Addresses.allowed(port)) throw NotAllowed()
    val own by lazy(Addresses::own)
    val socket = connect(host, port, ms, each, sockets, ::findForSite) { Addresses.allowed(it, nat64, own) }
    if (!carries(socket)) throw NotBound()
    socket.tcpNoDelay = true
    return socket
}
