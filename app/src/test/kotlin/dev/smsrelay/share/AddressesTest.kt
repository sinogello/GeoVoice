package dev.smsrelay.share

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.Inet6Address
import java.net.InetAddress
import java.net.NetworkInterface

class AddressesTest {
    private val nat64 = address("2000:64::").address.copyOf(12)
    private val own = setOf("11.0.0.7", "2000:1::7", "fe80::7").map(::address)

    private fun address(text: String) = InetAddress.getByName(text)
    private fun allowed(text: String) = Addresses.allowed(address(text), nat64, own)

    /** The first and the last one of each range are not allowed, and what lies right beside it is. */
    private fun no(vararg ranges: String) = ranges.forEach { range ->
        val (before, first, last, after) = range.split(' ')
        assertEquals(range, listOf(true, false, false, true), listOf(before, first, last, after).map { it == "-" || allowed(it) })
    }

    @Test
    fun `IPv4 only to public addresses`() {
        no(
            "- 0.0.0.0 0.255.255.255 1.0.0.0",
            "9.255.255.255 10.0.0.0 10.255.255.255 11.0.0.0",
            "100.63.255.255 100.64.0.0 100.127.255.255 100.128.0.0",
            "126.255.255.255 127.0.0.0 127.255.255.255 128.0.0.0",
            "169.253.255.255 169.254.0.0 169.254.255.255 169.255.0.0",
            "172.15.255.255 172.16.0.0 172.31.255.255 172.32.0.0",
            "191.255.255.255 192.0.0.0 192.0.0.255 192.0.1.0",
            "192.0.1.255 192.0.2.0 192.0.2.255 192.0.3.0",
            "192.88.98.255 192.88.99.0 192.88.99.255 192.88.100.0",
            "192.167.255.255 192.168.0.0 192.168.255.255 192.169.0.0",
            "198.17.255.255 198.18.0.0 198.19.255.255 198.20.0.0",
            "198.51.99.255 198.51.100.0 198.51.100.255 198.51.101.0",
            "203.0.112.255 203.0.113.0 203.0.113.255 203.0.114.0",
            "223.255.255.255 224.0.0.0 255.255.255.255 -",
        )
        assertFalse(allowed("239.255.255.255"))
        assertFalse(allowed("240.0.0.0"))
    }

    @Test
    fun `IPv6 only to public addresses`() {
        no(
            "- :: 1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff 2000::",
            "2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff 2001:: 2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff 2001:200::",
            "2001:db7:ffff:ffff:ffff:ffff:ffff:ffff 2001:db8:: 2001:db8:ffff:ffff:ffff:ffff:ffff:ffff 2001:db9::",
            "2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff 2002:: 2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff 2003::",
            "3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff 3fff:: 3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff 3fff:1000::",
            "3fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff 4000:: ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff -",
        )
        for (text in listOf("::1", "fe80::1", "fec0::1", "fc00::1", "fd00::1", "ff02::fb", "100::1", "5f00::1")) assertFalse(text, allowed(text))
    }

    @Test
    fun `an IPv4 address in an IPv6 one counts as what it is`() {
        for (start in listOf("64:ff9b::", "2000:64::")) {
            assertTrue(allowed(start + "11.0.0.1"))
            for (end in listOf("127.0.0.1", "0.0.0.0", "10.1.2.3", "192.168.1.1", "100.100.1.1", "11.0.0.7")) assertFalse(start + end, allowed(start + end))
        }
        // Java makes an IPv4 address of this one. In case it does not:
        fun mapped(vararg end: Byte) = Inet6Address.getByAddress(null, ByteArray(10) + byteArrayOf(-1, -1) + end, -1)
        assertEquals(16, mapped(127, 0, 0, 1).address.size)
        assertFalse(Addresses.allowed(mapped(127, 0, 0, 1), null, own))
        assertFalse(Addresses.allowed(mapped(0, 0, 0, 0), null, own))
        assertTrue(Addresses.allowed(mapped(11, 0, 0, 1), null, own))
        // Without such a thing in the network it is an address like others, and this way of writing it is not a public one.
        assertTrue(Addresses.allowed(address("2000:64::127.0.0.1"), null, own))
        assertFalse(allowed("::127.0.0.1"))
        assertFalse(allowed("::11.0.0.1"))
        assertFalse(allowed("64:ff9b:1::11.0.0.1"))
    }

    @Test
    fun `not to the phone itself`() {
        assertTrue(allowed("11.0.0.8"))
        assertFalse(allowed("11.0.0.7"))
        assertTrue(allowed("2000:1::8"))
        assertFalse(allowed("2000:1::7"))
        val interfaces = NetworkInterface.getNetworkInterfaces().toList()
        assertTrue(Addresses.own().containsAll(interfaces.flatMap { it.inetAddresses.toList() }))
        assertTrue(address("127.0.0.1") in Addresses.own())
    }

    @Test
    fun `no mail, and no port that does not exist`() {
        for (port in listOf(1, 24, 26, 80, 443, 465, 587, 65535)) assertTrue("$port", Addresses.allowed(port))
        for (port in listOf(25, 0, -1, 65536)) assertFalse("$port", Addresses.allowed(port))
    }
}
