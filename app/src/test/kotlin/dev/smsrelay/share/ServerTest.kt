package dev.smsrelay.share

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.security.KeyStore
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ServerSocketFactory
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import kotlin.concurrent.thread

class ServerTest {
    private val way = FakeWay()
    private val sockets = Sockets()
    private var relay = FakeRelay()

    @After
    fun end() {
        sockets.close()
        relay.close()
    }

    private fun open(server: Server = Server(relay.address, KEY, TRUSTING), mobile: Boolean = false) =
        server.connection(way, "1700000000001.2", mobile, 2_000, 1_000, sockets)

    private fun whoami(server: Server = Server(relay.address, KEY, TRUSTING)) = server.whoami(way, 2_000, 1_000, sockets)

    private fun code(task: () -> Unit) = try {
        task()
        fail("no exception")
    } catch (e: Refused) {
        e.code
    }

    private fun breaksOff(task: () -> Unit) = try {
        task()
        fail("no exception")
    } catch (e: IOException) {
        assertFalse(e is Refused)
    }

    private fun tls() {
        relay.close()
        relay = FakeRelay(FACTORY)
    }

    @Test
    fun `what it asks for`() {
        open().close()
        open(mobile = true).close()
        assertEquals("198.51.100.7", whoami())
        val (phone, mobile, whoami) = relay.requests
        assertEquals("GET /share/phone HTTP/1.1", phone.path)
        val all = mapOf("host" to "localhost:${relay.port}", "authorization" to "Bearer $KEY")
        val asked = all + mapOf("connection" to "Upgrade", "upgrade" to "geovoice-share", "share-session" to "1700000000001.2")
        assertEquals(asked + ("share-via" to "wifi"), phone.fields)
        assertEquals(asked + ("share-via" to "mobile"), mobile.fields)
        assertEquals("GET /share/whoami HTTP/1.1", whoami.path)
        assertEquals(all + ("connection" to "close"), whoami.fields)
        assertEquals(listOf("bind", "find localhost", "connect 127.0.0.1"), way.steps.take(3))
    }

    @Test
    fun `what comes right after the head belongs to the site`() {
        relay.phone = { FakeRelay.UPGRADE.replace("Upgrade: ", "upgrade:").replace("\r\nC", "\r\nDate: x\r\nC") + "\r\nhello\n" }
        val input = open().input
        assertEquals("\r\nhello\n", String(ByteArray(8) { input.read().toByte() }))
    }

    @Test
    fun `any other answer`() {
        for (code in listOf(200, 401, 404, 409, 502, 503)) {
            relay.phone = { FakeRelay.http(code, "no") }
            assertEquals(code, code { open() })
        }
        for (head in listOf("", "Upgrade: websocket\r\n")) {
            relay.phone = { "HTTP/1.1 101 Switching Protocols\r\n$head\r\n" }
            assertEquals(101, code { open() })
        }
        val nonsense = listOf("", "\r\n\r\n", "HTTP/1.1 101", "SSH-2.0-x\r\n\r\n", "HTTP/1.1 abc x\r\n\r\n", "x".repeat(20_000))
        for (answer in nonsense + "HTTP/1.1 101 x\r\nUpgrade: geovoice-share\r\n") { // the last one ends in the middle
            relay.phone = { answer }
            breaksOff { open() }
        }
    }

    @Test
    fun `its address, however it is sent`() {
        fun says(head: String, body: String, code: Int = 200) {
            relay.whoami = { "HTTP/1.1 $code Some Words\r\n$head\r\n$body" }
        }
        says("Content-Length: 11\r\n", "2000:1::9\r\nrest")
        assertEquals("2000:1::9", whoami())
        says("", "198.51.100.8\n")
        assertEquals("198.51.100.8", whoami())
        says("Transfer-Encoding: chunked\r\n", "c\r\n198.51.100.8\r\n0\r\n\r\n")
        assertEquals("198.51.100.8", whoami())
        for (code in listOf(401, 502, 503)) {
            says("", "198.51.100.8", code)
            assertEquals(code, code { whoami() })
        }
        for (body in listOf("", "<html>", "x".repeat(5_000), "1".repeat(200))) {
            says("", body)
            breaksOff { whoami() }
        }
    }

    @Test
    fun `TLS, and the key only for the one that the certificate belongs to`() {
        tls()
        for (host in listOf("bridge.test", "127.0.0.1", "[::1]")) {
            relay.phone = { FakeRelay.UPGRADE + "hello" }
            val wire = open(Server("https://$host:${relay.port}", KEY, TRUSTING))
            assertEquals("hello", String(ByteArray(5) { wire.input.read().toByte() }))
            assertEquals("$host:${relay.port}", relay.requests.last().fields["host"])
            assertEquals("198.51.100.7", whoami(Server("https://$host:${relay.port}", KEY, TRUSTING)))
        }
        relay.requests.clear()
        way.names["other.test"] = listOf("127.0.0.1")
        for (server in listOf(Server("https://other.test:${relay.port}", KEY, TRUSTING), Server("https://bridge.test:${relay.port}", KEY) { DEFAULT })) {
            for (ask in listOf({ open(server) }, { whoami(server) })) {
                try {
                    ask()
                    fail("connected")
                } catch (_: SSLException) {
                }
            }
        }
        sockets.close()
        assertEquals("nobody has been asked anything", 0, relay.requests.size)
        assertEquals(10, way.sockets.size)
        assertTrue(way.sockets.all(Socket::isClosed))
    }

    @Test
    fun `half of a TLS connection can end while the other goes on`() {
        tls()
        val wire = open(Server("https://bridge.test:${relay.port}", KEY, TRUSTING))
        val line = relay.line()
        wire.write("last".toByteArray())
        wire.finish()
        assertEquals("last", line.rest())
        line.send("more".toByteArray())
        assertEquals("more", String(ByteArray(4) { wire.input.read().toByte() }))
        wire.close()
    }

    @Test
    fun `a TLS connection is closed at once, although the other end does not read`() {
        tls()
        val wire = open(Server("https://bridge.test:${relay.port}", KEY, TRUSTING))
        relay.line()
        val written = AtomicInteger()
        val writes = thread { runCatching { while (true) { wire.write(ByteArray(100_000)); written.incrementAndGet() } } }
        do { val before = written.get(); Thread.sleep(100) } while (written.get() != before) // until it hangs
        val closes = thread { wire.close() }
        for (thread in listOf(closes, writes)) {
            thread.join(1_000)
            assertFalse(thread.isAlive)
        }
    }

    @Test
    fun `the usual ports`() {
        for ((address, port) in mapOf("https://bridge.test" to 443, "http://localhost" to 80)) {
            val asked = ArrayList<Int>()
            val fake = object : Way {
                override fun find(host: String): List<InetAddress> = listOf(InetAddress.getLoopbackAddress())
                override fun socket() = object : Socket() {
                    override fun connect(to: SocketAddress, ms: Int) {
                        asked += (to as InetSocketAddress).port
                        throw IOException("enough")
                    }
                }
                override fun datagrams(): Nothing = throw IOException("not asked for here")
            }
            breaksOff { Server(address, KEY, TRUSTING).whoami(fake, 1_000, 1_000, sockets) }
            assertEquals(listOf(port), asked)
        }
    }

    private companion object {
        const val KEY = "AbC-_123"

        /** Made here, for bridge.test and for this computer. */
        val KEYS: KeyStore by lazy {
            val file = File.createTempFile("relay", ".p12").apply { delete() }
            val made = ProcessBuilder(
                File(System.getProperty("java.home"), "bin/keytool").path, "-genkeypair", "-keystore", file.path, "-storepass", "password", "-keyalg", "EC",
                "-dname", "CN=relay", "-ext", "san=dns:bridge.test,ip:127.0.0.1,ip:::1",
            ).redirectErrorStream(true).start()
            val said = made.inputStream.reader().readText()
            check(made.waitFor() == 0) { said }
            file.deleteOnExit()
            KeyStore.getInstance("PKCS12").apply { file.inputStream().use { load(it, "password".toCharArray()) } }
        }
        val FACTORY: ServerSocketFactory by lazy {
            val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(KEYS, "password".toCharArray()) }
            SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }.serverSocketFactory
        }
        val TRUSTING = {
            val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(KEYS) }
            SSLContext.getInstance("TLS").apply { init(null, trust.trustManagers, null) }.socketFactory
        }
        val DEFAULT = SSLSocketFactory.getDefault() as SSLSocketFactory
    }
}
