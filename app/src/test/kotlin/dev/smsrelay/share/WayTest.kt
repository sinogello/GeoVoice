package dev.smsrelay.share

import dev.smsrelay.eventually
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

class WayTest {
    private val mobile = FakeMobile()
    private val sockets = Sockets()
    private val site = ServerSocket(0, 50, InetAddress.getLoopbackAddress())

    @After
    fun end() {
        sockets.close()
        site.close()
    }

    private fun connect(host: String = "site.example.com", port: Int = site.localPort, ms: Long = 1_000, sockets: Sockets = this.sockets) =
        mobile.site(host, port, ms, 100, sockets)

    /** What the relay hears when it does not work, and that nothing stays open. */
    private fun fails(host: String = "site.example.com", port: Int = site.localPort, ms: Long = 1_000): Answer {
        val sockets = Sockets()
        try {
            connect(host, port, ms, sockets)
        } catch (e: IOException) {
            sockets.close()
            assertTrue(mobile.sockets.all(Socket::isClosed))
            return Answer.to(e)
        }
        throw AssertionError("connected")
    }

    private fun steps(vararg expected: String) = assertEquals(expected.toList(), mobile.steps)

    @Test
    fun `binds, looks up, connects and compares, in this order`() {
        val socket = connect()
        site.accept().use {
            it.getOutputStream().write(7)
            assertEquals(7, socket.getInputStream().read())
        }
        steps("bind", "find site.example.com", "connect 11.0.0.1", "compare")
        assertTrue(socket.tcpNoDelay)
    }

    @Test
    fun `an address instead of a name`() {
        connect("11.0.0.9")
        connect("2000:1::9")
        steps("bind", "find 11.0.0.9", "connect 11.0.0.9", "compare", "bind", "find 2000:1::9", "connect 2000:1:0:0:0:0:0:9", "compare")
    }

    @Test
    fun `without a binding nothing is looked up or connected`() {
        mobile.onBind = { throw SocketException("Binding socket to network 100 failed: ENONET (Machine is not on the network)") }
        assertEquals(Answer.NO_MOBILE, fails())
        steps("bind")
    }

    @Test
    fun `a lookup that Android does not allow`() {
        mobile.onFind = { throw SecurityException("Permission denied (missing INTERNET permission?)") }
        assertEquals(Answer.NO_MOBILE, fails())
        steps("bind", "find site.example.com")
    }

    @Test
    fun `no such name`() {
        assertEquals(Answer.NO_NAME, fails("nobody.example.com"))
        mobile.names["empty.example.com"] = emptyList()
        assertEquals(Answer.NO_NAME, fails("empty.example.com"))
    }

    @Test
    fun `addresses that are not allowed are never connected`() {
        mobile.nat64 = InetAddress.getByName("2000:64::").address.copyOf(12)
        mobile.names["inside.example.com"] = listOf("192.168.1.1", "0.0.0.0", "127.0.0.1", "::1", "64:ff9b::10.0.0.1", "2000:64::127.0.0.1")
        assertEquals(Answer.REFUSED, fails("inside.example.com"))
        for (host in listOf("10.0.0.1", "::ffff:127.0.0.1", "fe80::1", "localhost")) assertEquals(host, Answer.REFUSED, fails(host))
        assertTrue(mobile.steps.none { it.startsWith("connect") })
    }

    @Test
    fun `of several addresses only those that are allowed`() {
        mobile.names["both.example.com"] = listOf("127.0.0.1", "11.0.0.1")
        connect("both.example.com")
        steps("bind", "find both.example.com", "connect 11.0.0.1", "compare")
    }

    @Test
    fun `port 25 is refused before anything is done`() {
        for (port in listOf(25, 0, 70_000)) assertEquals(Answer.REFUSED, fails(port = port))
        steps()
    }

    @Test
    fun `each address gets a new socket that is bound, and a part of the time`() {
        mobile.names["old.example.com"] = listOf("11.0.0.2", "11.0.0.3", "11.0.0.1")
        connect("old.example.com")
        steps("bind", "find old.example.com", "connect 11.0.0.2", "bind", "connect 11.0.0.3", "bind", "connect 11.0.0.1", "compare")
        assertEquals(3, mobile.sockets.size)
        assertEquals(listOf(100, 100), mobile.waits.take(2))
        assertTrue("the last one has what is left: ${mobile.waits}", mobile.waits[2] in 500..900)
    }

    @Test
    fun `if the network is gone by the second address the rest of them does not count`() {
        mobile.names["old.example.com"] = listOf("11.0.0.3", "11.0.0.1")
        mobile.onConnect = { mobile.onBind = { throw SocketException("ENONET") } }
        assertEquals(Answer.NO_MOBILE, fails("old.example.com"))
        steps("bind", "find old.example.com", "connect 11.0.0.3", "bind")
    }

    @Test
    fun `a site that does not answer, and one that does not want to`() {
        mobile.names["silent.example.com"] = listOf("11.0.0.2")
        assertEquals(Answer.SLOW, fails("silent.example.com", ms = 150))
        mobile.names["silent.example.com"] = List(5) { "11.0.0.2" }
        assertEquals(Answer.SLOW, fails("silent.example.com", ms = 150))
        mobile.names["closed.example.com"] = listOf("11.0.0.3")
        assertEquals(Answer.NO_SITE, fails("closed.example.com"))
    }

    @Test
    fun `a connection that goes through something else is none`() {
        mobile.carries = false
        assertEquals(Answer.NO_MOBILE, fails())
        steps("bind", "find site.example.com", "connect 11.0.0.1", "compare")
    }

    @Test
    fun `who comes back too late from a lookup connects nothing`() {
        val late = CountDownLatch(1)
        mobile.names["old.example.com"] = listOf("11.0.0.9", "11.0.0.1") // not even the second one, which would get a new socket
        mobile.onFind = { late.await() }
        val waits = thread { runCatching { connect("old.example.com") } }
        eventually(2) { mobile.steps.size }
        sockets.close()
        assertTrue(mobile.sockets.single().isClosed)
        late.countDown()
        waits.join(1_000)
        site.soTimeout = 1
        assertTrue(runCatching { site.accept() }.isFailure)
        assertTrue(mobile.sockets.all(Socket::isClosed))
    }

    @Test
    fun `sites cannot use up all the lookups that Android lets the app have`() {
        val late = CountDownLatch(1)
        mobile.onFind = { if (it == "slow.example.com") late.await() }
        mobile.names["slow.example.com"] = listOf("11.0.0.3")
        val all = List(192) { thread { runCatching { connect("slow.example.com", ms = 5_000) } } }
        eventually(192) { mobile.steps.count { it == "find slow.example.com" } }
        assertEquals(Answer.SLOW, runCatching { connect() }.exceptionOrNull()?.let(Answer::to))
        mobile.connect("localhost", site.localPort, 1_000, 100, sockets).close() // the way to the server does not depend on that
        late.countDown()
        all.forEach { it.join() }
        connect().close()
    }

    @Test
    fun `Android's words`() {
        val seen = SocketException("Binding socket to network 100 failed: EPERM (Operation not permitted)")
        assertTrue(NotBound(seen).says("EPERM"))
        assertTrue(NotBound(IOException("x", IOException("bindSocketToNetwork failed: EPERM (Operation not permitted)"))).says("EPERM"))
        assertFalse(NotBound(SocketException("Binding socket to network 100 failed: ENONET (Machine is not on the network)")).says("EPERM"))
        assertFalse(null.says("EPERM"))
    }
}
