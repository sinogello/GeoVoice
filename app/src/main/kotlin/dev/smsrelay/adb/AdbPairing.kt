package dev.smsrelay.adb

import java.io.DataInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** The phone has not accepted the six digits. */
class WrongCode : IOException("wrong code")

/**
 * The pairing of Android's wireless debugging, what `adb pair` does. It runs inside TLS, where nobody has shown who they are yet:
 * [exported] is what both ends of this TLS connection know and nobody in between, and it goes into the password.
 */
class AdbPairing(private val client: Boolean, input: InputStream, private val output: OutputStream, private val exported: ByteArray) {
    private val input = DataInputStream(input)

    /** Gives the other side [mine], and returns what it has given. Both begin with a byte that says what they are. */
    fun exchange(code: String, mine: ByteArray): ByteArray {
        val agreement = Spake2(client, code.toByteArray() + exported)
        write(MESSAGE, agreement.message)
        val theirs = read(MESSAGE)
        val key = SecretKeySpec(hkdf(agreement.key(theirs)), "AES")
        write(PEER, seal(key, mine.copyOf(PEER_BYTES)))
        // With another code neither side can read the other's, and the phone goes without a word. Mostly after it has sent its own.
        val sealed = try { read(PEER) } catch (e: IOException) { throw if (e is SocketTimeoutException) e else WrongCode() }
        return try { open(key, sealed) } catch (_: GeneralSecurityException) { throw WrongCode() }
    }

    private fun write(type: Int, body: ByteArray) {
        output.write(ByteBuffer.allocate(HEAD_BYTES + body.size).put(VERSION.toByte()).put(type.toByte()).putInt(body.size).put(body).array())
        output.flush()
    }

    private fun read(type: Int): ByteArray {
        val version = input.readUnsignedByte()
        val given = input.readUnsignedByte()
        val size = input.readInt()
        if (version != VERSION || given != type || size !in 1..2 * PEER_BYTES) throw IOException("not a pairing: $version $given $size")
        return ByteArray(size).also(input::readFully)
    }

    companion object {
        private const val VERSION = 1
        private const val HEAD_BYTES = 6
        private const val MESSAGE = 0
        private const val PEER = 1
        private const val PEER_BYTES = 8192

        /** What stands for [exported]: how the bytes are asked for, and how many. The zero byte belongs to it. */
        const val LABEL = "adb-label\u0000"
        const val EXPORTED_BYTES = 64

        /** Before the public key of a computer. The phone answers with its name, behind [NAME]. */
        const val KEY: Byte = 0
        const val NAME: Byte = 1

        // One message each way, so the counter that makes up the nonce is always 0.
        private fun seal(key: SecretKeySpec, plain: ByteArray) = cipher(Cipher.ENCRYPT_MODE, key).doFinal(plain)
        private fun open(key: SecretKeySpec, sealed: ByteArray) = cipher(Cipher.DECRYPT_MODE, key).doFinal(sealed)
        private fun cipher(mode: Int, key: SecretKeySpec) =
            Cipher.getInstance("AES/GCM/NoPadding").apply { init(mode, key, GCMParameterSpec(128, ByteArray(12))) }

        /** The first 16 bytes of HKDF with SHA-256 and no salt. */
        private fun hkdf(secret: ByteArray): ByteArray {
            fun mac(key: ByteArray, text: ByteArray) = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(text)
            return mac(mac(ByteArray(32), secret), "adb pairing_auth aes-128-gcm key".toByteArray() + 1).copyOf(16)
        }
    }
}
