package dev.smsrelay.adb

import java.io.ByteArrayInputStream
import java.math.BigInteger
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPrivateCrtKey
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import javax.net.ssl.SSLContext
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.SSLEngine

/** By this the phone's debugging service knows the app: what `~/.android/adbkey` is on a computer. */
class AdbKey(private val private: RSAPrivateCrtKey) {
    private val modulus = private.modulus

    /** To be kept, and given to [of]. */
    val saved: String get() = Base64.getEncoder().encodeToString(private.encoded)

    /** The public half in adb's own format: a struct of C with everything that saves the other side a calculation, and a name. */
    fun publicKey(name: String): ByteArray {
        val word = ONE.shiftLeft(32)
        val struct = ByteBuffer.allocate(4 + 4 + BYTES + BYTES + 4).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(BYTES / 4)
            .putInt((word - modulus.modInverse(word)).toInt())
            .put(littleEndian(modulus))
            .put(littleEndian(ONE.shiftLeft(2 * 8 * BYTES).mod(modulus)))
            .putInt(private.publicExponent.toInt())
        return "${Base64.getEncoder().encodeToString(struct.array())} $name\u0000".toByteArray()
    }

    /**
     * Only the key in it counts, so it never expires, and its name is the one that the phone's service has for the key. By hand, because Android has
     * nothing public that makes one.
     */
    val certificate: X509Certificate by lazy {
        val algorithm = der(0x30, der(0x06, hex("2a864886f70d01010b")), der(0x05)) // sha256WithRSAEncryption
        val time = der(0x30, der(0x17, "200101000000Z".toByteArray()), der(0x18, "99991231235959Z".toByteArray()))
        val public = der(
            0x30, der(0x30, der(0x06, hex("2a864886f70d010101")), der(0x05)),
            der(0x03, byteArrayOf(0), der(0x30, der(0x02, modulus.toByteArray()), der(0x02, private.publicExponent.toByteArray()))),
        )
        val print = MessageDigest.getInstance("SHA-256").digest(public).joinToString("") { "%02X".format(it) }
        fun part(id: String, text: String) = der(0x31, der(0x30, der(0x06, hex(id)), der(0x0c, text.toByteArray())))
        val name = der(0x30, part("55040a", "AdbKey-0"), part("550403", print))
        val body = der(0x30, der(0xa0, der(0x02, byteArrayOf(2))), der(0x02, byteArrayOf(1)), algorithm, name, time, name, public)
        val signature = Signature.getInstance("SHA256withRSA").apply { initSign(private); update(body) }.sign()
        val all = der(0x30, body, algorithm, der(0x03, byteArrayOf(0), signature))
        CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(all)) as X509Certificate
    }

    /** Shows this key to whoever asks, and trusts anybody: for pairing the code proves who it is, and later on it is the phone itself. */
    val tls: SSLContext by lazy {
        SSLContext.getInstance("TLSv1.3").apply { init(arrayOf(Shown()), arrayOf(Anybody), null) }
    }

    /** Whether it was among the keys that the phone's service knows, when it last asked for one. Null: it has not asked. */
    @Volatile var isKnown: Boolean? = null
        private set

    private fun shown(known: Array<out Principal>?): String {
        isKnown = certificate.subjectX500Principal in known.orEmpty()
        return "adb"
    }

    private inner class Shown : X509ExtendedKeyManager() {
        override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = shown(issuers)
        override fun chooseEngineClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?) = shown(issuers)
        override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: Socket?) = "adb"
        override fun chooseEngineServerAlias(type: String?, issuers: Array<out Principal>?, engine: SSLEngine?) = "adb"
        override fun getClientAliases(type: String?, issuers: Array<out Principal>?) = arrayOf("adb")
        override fun getServerAliases(type: String?, issuers: Array<out Principal>?) = arrayOf("adb")
        override fun getCertificateChain(alias: String?) = arrayOf(certificate)
        override fun getPrivateKey(alias: String?): PrivateKey = private
    }

    @Suppress("CustomX509TrustManager", "TrustAllX509TrustManager")
    private object Anybody : X509ExtendedTrustManager() {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?, socket: Socket?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, socket: Socket?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?, engine: SSLEngine?) = Unit
        override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    }

    companion object {
        private const val BYTES = 2048 / 8
        private val ONE = BigInteger.ONE

        /** Takes a second or so. */
        fun create() = AdbKey(
            KeyPairGenerator.getInstance("RSA").apply { initialize(8 * BYTES, SecureRandom()) }.generateKeyPair().private as RSAPrivateCrtKey,
        )

        /** Throws if [saved] is not one. */
        fun of(saved: String) = AdbKey(
            KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(saved))) as RSAPrivateCrtKey,
        )

        private fun littleEndian(number: BigInteger): ByteArray {
            val bytes = number.toByteArray()
            return ByteArray(BYTES) { i -> bytes.getOrElse(bytes.size - 1 - i) { 0 } }
        }

        private fun hex(text: String) = text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

        private fun der(tag: Int, vararg parts: ByteArray): ByteArray {
            val content = parts.fold(ByteArray(0)) { all, part -> all + part }
            val n = content.size
            val length = if (n < 128) byteArrayOf(n.toByte()) else BigInteger.valueOf(n.toLong()).toByteArray().dropWhile { it == 0.toByte() }
                .let { listOf((0x80 or it.size).toByte()) + it }.toByteArray()
            return byteArrayOf(tag.toByte()) + length + content
        }
    }
}
