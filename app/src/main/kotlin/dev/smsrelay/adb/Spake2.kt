package dev.smsrelay.adb

import java.math.BigInteger
import java.math.BigInteger.ONE
import java.math.BigInteger.ZERO
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * SPAKE2 over edwards25519, exactly as BoringSSL does it, because Android's side of the pairing is BoringSSL. Both sides know a short
 * password, and end up with the same long key. Whoever does not know the password learns nothing, and has one guess for each try.
 *
 * With plain big integers the time it takes tells something about the numbers. They are used once, and never leave the phone.
 */
class Spake2(private val client: Boolean, password: ByteArray, random: SecureRandom = SecureRandom()) {
    private val hash = MessageDigest.getInstance("SHA-512").digest(password)
    private val secret = BigInteger(512, random).mod(L).shiftLeft(3) // a multiple of 8 takes no part of the key from a point of small order

    // BoringSSL once forgot to multiply this one by 8, and has added multiples of the order since: the same point, with the low bits clear.
    private val scalar = generateSequence(littleEndian(hash).mod(L)) { it + L }.first { it.mod(EIGHT) == ZERO }

    /** For the other side. */
    val message: ByteArray = (BASE * secret + (if (client) M else N) * scalar).encoded()

    /** 64 bytes. Throws if [theirs] is not a point. If the passwords differ, nothing shows it but another key on each side. */
    fun key(theirs: ByteArray): ByteArray {
        val shared = (Point.of(theirs) + (if (client) N else M) * (L * EIGHT - scalar)) * secret
        val (first, second) = if (client) message to theirs else theirs to message
        val all = MessageDigest.getInstance("SHA-512")
        for (part in listOf(CLIENT, SERVER, first, second, shared.encoded(), hash)) {
            all.update(ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(part.size.toLong()).array())
            all.update(part)
        }
        return all.digest()
    }

    /** In extended coordinates: x = X/Z, y = Y/Z, xy = T/Z. */
    private class Point(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger) {
        operator fun plus(o: Point): Point {
            val a = (y - x) * (o.y - o.x) % P
            val b = (y + x) * (o.y + o.x) % P
            val c = t * D2 % P * o.t % P
            val d = z * TWO * o.z % P
            val e = b - a
            val f = d - c
            val g = d + c
            val h = b + a
            return Point((e * f).mod(P), (g * h).mod(P), (f * g).mod(P), (e * h).mod(P))
        }

        operator fun times(n: BigInteger): Point {
            var sum = Point(ZERO, ONE, ONE, ZERO)
            for (bit in n.bitLength() - 1 downTo 0) {
                sum += sum
                if (n.testBit(bit)) sum += this
            }
            return sum
        }

        fun encoded(): ByteArray {
            val inverse = z.modInverse(P)
            val even = !(x * inverse).mod(P).testBit(0)
            val bytes = (y * inverse).mod(P).let { if (even) it else it.setBit(255) }.toByteArray()
            return ByteArray(32) { i -> bytes.getOrElse(bytes.size - 1 - i) { 0 } }
        }

        companion object {
            fun of(bytes: ByteArray): Point {
                require(bytes.size == 32)
                val all = littleEndian(bytes)
                val y = all.clearBit(255)
                val above = (y * y - ONE).mod(P)
                val below = (D * y * y + ONE).mod(P)
                val guess = above * below.modPow(THREE, P) * (above * below.modPow(SEVEN, P)).modPow((P - FIVE) / EIGHT, P) % P
                val x = listOf(guess, guess * ROOT % P).firstOrNull { it * it % P * below % P == above }
                requireNotNull(x) { "not a point of the curve" }
                val right = if (x.testBit(0) == all.testBit(255)) x else (P - x).mod(P)
                return Point(right, y.mod(P), ONE, right * y % P)
            }
        }
    }

    private companion object {
        // As they are in Android, with the zero byte that ends them there.
        val CLIENT = "adb pair client\u0000".toByteArray()
        val SERVER = "adb pair server\u0000".toByteArray()

        val TWO: BigInteger = 2.toBigInteger() // Android 12 has none
        val THREE: BigInteger = 3.toBigInteger()
        val FIVE: BigInteger = 5.toBigInteger()
        val SEVEN: BigInteger = 7.toBigInteger()
        val EIGHT: BigInteger = 8.toBigInteger()
        val P: BigInteger = ONE.shiftLeft(255) - 19.toBigInteger()
        val L: BigInteger = ONE.shiftLeft(252) + BigInteger("27742317777372353535851937790883648493") // the order of BASE
        val D: BigInteger = (-121665).toBigInteger() * 121666.toBigInteger().modInverse(P) % P + P
        val D2: BigInteger = D * TWO % P
        val ROOT: BigInteger = TWO.modPow((P - ONE) / 4.toBigInteger(), P) // of -1

        val BASE = Point.of(ByteArray(32) { if (it == 0) 0x58 else 0x66 })

        // Nobody knows how these two are related to BASE: they come out of a hash.
        val M = Point.of(hex("5ada7e4bf6ddd9adb6626d32131c6b5c51a1e347a3478f53cfcf441b88eed12e"))
        val N = Point.of(hex("10e3df0ae37d8e7a99b5fe74b44672103dbddcbd06af680d71329a11693bc778"))

        fun hex(text: String) = text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        fun littleEndian(bytes: ByteArray) = BigInteger(1, bytes.reversedArray())
    }
}
