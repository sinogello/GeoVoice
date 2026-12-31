package dev.smsrelay.adb

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.math.BigInteger
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPrivateCrtKey
import java.util.Base64
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509ExtendedTrustManager

class AdbTest {
    /** Two ends, each with what it reads and what it writes. */
    private class Wire {
        private val there = PipedInputStream(65536)
        private val back = PipedInputStream(65536)
        val app = back to PipedOutputStream(there)
        val phone = there to PipedOutputStream(back)
    }

    private fun <T> beside(block: () -> T) = Executors.newSingleThreadExecutor().run { submit(Callable { block() }).also { shutdown() } }

    @Test fun `both sides end up with the same key`() {
        repeat(20) {
            val app = Spake2(client = true, "123456".toByteArray())
            val phone = Spake2(client = false, "123456".toByteArray())
            val key = app.key(phone.message)
            assertEquals(64, key.size)
            assertArrayEquals(key, phone.key(app.message))
        }
    }

    /** The numbers come from somebody else's program, which has been checked against BoringSSL. */
    @Test fun `it is the key agreement of BoringSSL`() {
        fun random(lowest: Int) = object : SecureRandom() {
            override fun nextBytes(bytes: ByteArray) = bytes.indices.forEach { bytes[it] = (lowest + bytes.size - 1 - it).toByte() }
        }
        fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
        val password = "123456".toByteArray() + ByteArray(64) { it.toByte() }
        val app = Spake2(client = true, password, random(0x80))
        val phone = Spake2(client = false, password, random(0xc0))
        assertEquals("3d819612825b09197dc09864dab8e555748764c072713bb3d83105d27d6c5b10", hex(app.message))
        assertEquals("97aae890d05e6e04694439418610ab7a46755738cfbf09d0154cc51483a8f4c7", hex(phone.message))
        val key = "35d9d6bbb98fe66d6e1c4189ea3d7de948a7fb5a325126c63ce6c27f9c6b2857ac6c9ad3a66247dfc95435df1bd7a647082ab235ef6fb62ec8c3dca4be6a5c49"
        assertEquals(key, hex(app.key(phone.message)))
        assertEquals(key, hex(phone.key(app.message)))
    }

    @Test fun `another password makes another key`() {
        val app = Spake2(client = true, "123456".toByteArray())
        val phone = Spake2(client = false, "123457".toByteArray())
        assertFalse(app.key(phone.message).contentEquals(phone.key(app.message)))
    }

    @Test fun `what is no point is refused`() {
        val app = Spake2(client = true, "123456".toByteArray())
        assertThrows(IllegalArgumentException::class.java) { app.key(ByteArray(32) { 2 }) }
        assertThrows(IllegalArgumentException::class.java) { app.key(ByteArray(31)) }
    }

    @Test fun `pairing hands over the public key`() {
        val wire = Wire()
        val exported = ByteArray(64) { it.toByte() }
        val phone = beside { FakeAdbd().pair(wire.phone.first, wire.phone.second, exported, "012345") }
        val name = AdbPairing(true, wire.app.first, wire.app.second, exported).exchange("012345", byteArrayOf(AdbPairing.KEY) + KEY.publicKey("GeoVoice"))
        assertEquals("adb-fake", String(name, 1, 8))
        assertEquals(String(KEY.publicKey("GeoVoice")).trimEnd('\u0000'), phone.get())
    }

    @Test fun `with a wrong code both sides give up`() {
        for (exported in listOf(ByteArray(64), ByteArray(64) { 1 })) { // the second time somebody sits in between, who knows the code
            val wire = Wire()
            val phone = beside {
                try {
                    FakeAdbd().pair(wire.phone.first, wire.phone.second, ByteArray(64), if (exported[0] == 0.toByte()) "111111" else "222222")
                } finally {
                    wire.phone.second.close()
                }
            }
            assertThrows(WrongCode::class.java) { AdbPairing(true, wire.app.first, wire.app.second, exported).exchange("222222", ByteArray(1)) }
            assertEquals(WrongCode::class.java, assertThrows(ExecutionException::class.java) { phone.get() }.cause!!.javaClass)
        }
    }

    @Test fun `the public key is in adb's format`() {
        val (text, name) = String(KEY.publicKey("GeoVoice")).split(' ')
        assertEquals("GeoVoice\u0000", name)
        val struct = ByteBuffer.wrap(Base64.getDecoder().decode(text)).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(524, struct.capacity())
        assertEquals(64, struct.int)
        val inverse = struct.int
        val modulus = BigInteger(1, ByteArray(256).also(struct::get).reversedArray())
        assertEquals(-1, inverse * modulus.toInt())
        assertEquals(BigInteger.ONE.shiftLeft(4096).mod(modulus), BigInteger(1, ByteArray(256).also(struct::get).reversedArray()))
        assertEquals(65537, struct.int)
        assertEquals(modulus, PRIVATE.modulus)
    }

    @Test fun `a saved key is the same one`() {
        assertArrayEquals(KEY.publicKey("x"), AdbKey.of(KEY.saved).publicKey("x"))
        assertThrows(Exception::class.java) { AdbKey.of("AAAA") }
    }

    /** A phone that says which keys it knows, and takes no others. */
    private class Greeting(private vararg val known: AdbKey) : X509ExtendedTrustManager() {
        override fun getAcceptedIssuers() = known.map { it.certificate }.toTypedArray()
        override fun checkClientTrusted(chain: Array<out X509Certificate>, type: String?, socket: Socket?) {
            if (known.none { it.certificate.publicKey == chain[0].publicKey }) throw CertificateException()
        }
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?) = TODO()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = TODO()
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?) = TODO()
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, socket: Socket?) = TODO()
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = TODO()
    }

    /** [afterwards]: what the phone does when it has found out who we are. */
    private fun connect(phone: FakeAdbd, greeting: Greeting, afterwards: () -> Unit = {}): AdbConnection {
        val keys = KeyStore.getInstance("PKCS12").apply { load(null); setKeyEntry("adbd", PRIVATE, CharArray(0), arrayOf(KEY.certificate)) }
        val managers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(keys, CharArray(0)) }.keyManagers
        val context = SSLContext.getInstance("TLSv1.3").apply { init(managers, arrayOf(greeting), null) }
        ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { server ->
            beside {
                server.accept().use { plain ->
                    phone.serve(plain.inputStream, plain.outputStream) {
                        val tls = context.socketFactory.createSocket(plain, null, plain.port, true) as SSLSocket
                        tls.useClientMode = false
                        tls.needClientAuth = true
                        tls.startHandshake()
                        afterwards()
                        tls.inputStream to tls.outputStream
                    }
                }
            }
            return Adb.connect(server.localPort, KEY)
        }
    }

    @Test fun `a command runs and its output comes back`() {
        val phone = FakeAdbd { "out of <$it>\n手机" }
        connect(phone, Greeting(OTHER, KEY)).use { adb ->
            assertEquals("out of <id>\n手机", adb.shell("id"))
            assertEquals("out of <echo two>\n手机", adb.shell("echo two"))
        }
        assertEquals(listOf("CNXN host::", "STLS", "OPEN shell:id\u0000"), phone.seen.take(3))
    }

    @Test fun `what a command has said counts even if the service ends in the middle of it`() {
        assertEquals("was adb_enabled 0\n", connect(FakeAdbd(endsInTheMiddle = true) { "was adb_enabled 0\r\n" }, Greeting(OTHER, KEY)).use { it.shell("x") })
        assertThrows(IOException::class.java) { connect(FakeAdbd(endsInTheMiddle = true), Greeting(OTHER, KEY)).use { it.shell("x") } }
    }

    @Test fun `a phone that does not know the key breaks off, and that is told from everything else`() {
        assertThrows(NotPaired::class.java) { connect(FakeAdbd(), Greeting(OTHER)) }
        assertThrows(NotPaired::class.java) { connect(FakeAdbd(), Greeting()) }
        val e = assertThrows(IOException::class.java) { connect(FakeAdbd(), Greeting(OTHER, KEY)) { throw IOException("switched off") } }
        assertFalse(e is NotPaired)
    }

    @Test fun `the service is told from everything else that listens`() {
        fun listening(answer: (Socket) -> Unit) = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { server ->
            beside { server.accept().use(answer) }
            Adb.isThere(server.localPort)
        }
        assertTrue(listening { phone -> FakeAdbd().serve(phone.inputStream, phone.outputStream) { throw IOException() } })
        assertFalse(listening { it.outputStream.write("HTTP/1.1 400 Bad Request\r\n\r\n".toByteArray()) })
        assertFalse(listening { })
        assertFalse(Adb.isThere(ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }))
    }

    private companion object {
        val KEY = AdbKey.create()
        val OTHER = AdbKey.create()
        val PRIVATE = java.security.KeyFactory.getInstance("RSA")
            .generatePrivate(java.security.spec.PKCS8EncodedKeySpec(Base64.getDecoder().decode(KEY.saved))) as RSAPrivateCrtKey
    }
}
