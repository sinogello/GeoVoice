package dev.smsrelay.share

import java.net.InetAddress
import java.net.NetworkInterface

/** Where a site may be: at public addresses only. Nobody gets into the phone itself, or into the networks around it, by way of the phone. */
object Addresses {
    private val NO_IPV4 = listOf(
        "0.0.0.0/8", // for the phone that is the phone itself, no matter to which network a socket is bound
        "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24",
        "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
    ).map(::Range)
    private val IPV6 = Range("2000::/3")
    private val NO_IPV6 = listOf("2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20").map(::Range)

    // What comes before an IPv4 address that is written as an IPv6 one.
    private val MAPPED = ByteArray(12).apply { fill(-1, 10) }
    private val NAT64 = InetAddress.getByName("64:ff9b::").address.copyOf(12)

    fun allowed(port: Int) = port in 1..65535 && port != 25

    /** [nat64]: as in [Mobile]. [own]: the addresses of the phone itself. */
    fun allowed(address: InetAddress, nat64: ByteArray?, own: Collection<InetAddress>): Boolean {
        if (address in own) return false
        val bytes = address.address
        if (bytes.size == 4) return NO_IPV4.none { bytes in it }
        if (listOfNotNull(MAPPED, NAT64, nat64).any { bytes.copyOf(12).contentEquals(it) }) {
            return allowed(InetAddress.getByAddress(bytes.copyOfRange(12, 16)), nat64, own)
        }
        return bytes in IPV6 && NO_IPV6.none { bytes in it }
    }

    /** On all interfaces. */
    fun own(): Set<InetAddress> = NetworkInterface.getNetworkInterfaces().toList().flatMap { it.inetAddresses.toList() }.toSet()

    private class Range(text: String) {
        private val start = InetAddress.getByName(text.substringBefore('/')).address
        private val bits = text.substringAfter('/').toInt()

        operator fun contains(address: ByteArray) = (0 until bits).all { bit(address, it) == bit(start, it) }

        private fun bit(address: ByteArray, i: Int) = address[i / 8].toInt() shr (7 - i % 8) and 1
    }
}
