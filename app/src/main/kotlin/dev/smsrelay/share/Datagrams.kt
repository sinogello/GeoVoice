package dev.smsrelay.share

import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.IOException
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.ProtocolException
import java.nio.ByteBuffer
import java.util.Collections

/**
 * What a client sends and gets over UDP as long as its connection lasts: through one socket, to and from as many sites as it likes. What cannot be
 * sent is lost, as always with UDP. [passed]: so many bytes have come, from a site or for one. [failed]: it is over, and neither [send] nor [receive]
 * has noticed.
 */
class Datagrams(
    private val wire: Wire, private val mobile: Mobile, sockets: Sockets, private val passed: (Int, Boolean) -> Unit, private val failed: (Throwable) -> Unit,
) {
    private val socket = bound(sockets, mobile::datagrams)

    /** Whether it may send there. Nothing is heard from anybody else: whoever is in the same Wi-Fi could send something to this socket too. */
    private val known = Collections.synchronizedMap(Recent<InetAddress, Boolean>())
    private val names = Recent<String, InetAddress>()

    /** What is for the names that are being looked up right now. Both of these have the lock of [names]. */
    private val waiting = HashMap<String, ArrayList<DatagramPacket>>()

    /** Until the client is gone. */
    fun send() {
        val input = DataInputStream(BufferedInputStream(wire.input))
        var data = ByteArray(2048)
        while (!socket.isClosed) {
            val kind = input.read()
            if (kind == -1) return
            val length = when (kind) {
                IPV4 -> 4
                NAME -> input.readUnsignedByte()
                IPV6 -> 16
                else -> throw ProtocolException()
            }
            val host = ByteArray(length).also(input::readFully)
            val port = input.readUnsignedShort()
            val size = input.readUnsignedShort()
            if (input.readUnsignedShort() != CR_LF) throw ProtocolException()
            if (data.size < size) data = ByteArray(size)
            input.readFully(data, 0, size)
            passed(HEAD + length + size, false)
            if (!Addresses.allowed(port)) continue
            val packet = DatagramPacket(data, size).also { it.port = port }
            if (kind == NAME) sendTo(String(host), packet) else InetAddress.getByAddress(host).takeIf(::allowed)?.let { sendTo(it, packet) }
        }
    }

    /** Until the socket is closed, or the relay takes nothing more. */
    fun receive() {
        val packet = DatagramPacket(ByteArray(MOST + 1), MOST + 1)
        val frame = ByteBuffer.allocate(HEAD + 16 + MOST)
        while (true) {
            packet.length = MOST + 1
            socket.receive(packet)
            if (packet.length > MOST || known[packet.address] != true) continue
            val host = packet.address.address
            frame.clear()
            frame.put((if (host.size == 4) IPV4 else IPV6).toByte()).put(host).putShort(packet.port.toShort())
            frame.putShort(packet.length.toShort()).putShort(CR_LF.toShort()).put(packet.data, 0, packet.length)
            passed(frame.position(), true)
            wire.write(frame.array(), frame.position())
        }
    }

    private fun sendTo(address: InetAddress, packet: DatagramPacket) {
        packet.address = address
        try {
            socket.send(packet)
        } catch (e: IOException) {
            if (e.says("EPERM") || e.says("EACCES")) throw e // Android lets nothing through any more
        }
    }

    /**
     * To the first of its addresses that will do, and from then on always to that one. A lookup can take a minute, so it has a thread of its own, and
     * everything else goes on. What comes for the name in the meantime is sent after it, if all that waits is less than 64 KB.
     */
    private fun sendTo(name: String, packet: DatagramPacket) {
        synchronized(names) {
            names[name]?.takeIf(::allowed)?.let { return sendTo(it, packet) }
            if (waiting.values.flatten().sumOf { 1 + it.length / 1024 } >= 64) return
            val packets = waiting.getOrPut(name, ::ArrayList)
            packets += DatagramPacket(packet.data.copyOf(packet.length), packet.length).also { it.port = packet.port }
            if (packets.size > 1) return
        }
        shareThread("share name") {
            runCatching {
                val address = find(name)
                synchronized(names) {
                    val packets = waiting.remove(name)!!
                    if (address == null) return@runCatching
                    names[name] = address
                    packets.forEach { sendTo(address, it) }
                }
            }.onFailure(failed)
        }
    }

    private fun find(name: String): InetAddress? {
        mobile.datagrams().close() // if this network is gone, Android looks the name up on another one and says nothing. Binding fails then.
        val found = try {
            mobile.findForSite(name)
        } catch (_: IOException) {
            emptyList()
        }
        return found.firstOrNull(::allowed)
    }

    /** See "To a site" in PROTOCOL.md. */
    private fun allowed(address: InetAddress): Boolean {
        known[address]?.let { return it }
        val allowed = Addresses.allowed(address, mobile.nat64, Addresses.own())
        if (allowed && !mobile.carries(address)) return false // that can be different with the next one
        known[address] = allowed
        return allowed
    }

    /** Forgets what has not been asked for the longest. */
    private class Recent<K, V> : LinkedHashMap<K, V>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, V>?) = size > 1000
    }

    // As Trojan has them, so that the relay passes them on as they are: the kind of the address, the address, 2 bytes the port, 2 bytes the size, CR LF, the data.
    private companion object {
        const val IPV4 = 1
        const val NAME = 3 // has its length in front. In an answer it would be the end of the connection for Clash
        const val IPV6 = 4
        const val CR_LF = 0x0d0a
        const val HEAD = 7 // without the address

        /** Clash ends the connection if one is larger. */
        const val MOST = 8192
    }
}
