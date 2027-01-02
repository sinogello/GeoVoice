package dev.smsrelay.adb

import java.io.DataInputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The phone's side of wireless debugging. The real adb of the platform tools pairs with it, connects to it and runs commands on it, when it
 * gets TLS streams: that has been tried by hand, because it takes a newer Java than the one that builds the app.
 */
class FakeAdbd(private val endsInTheMiddle: Boolean = false, private val run: (String) -> String = { "" }) {
    /** What has come, in order. */
    val seen = CopyOnWriteArrayList<String>()

    /** Returns the public key of whoever has paired. */
    fun pair(input: InputStream, output: OutputStream, exported: ByteArray, code: String): String {
        val theirs = AdbPairing(client = false, input, output, exported).exchange(code, byteArrayOf(AdbPairing.NAME) + "adb-fake".toByteArray())
        check(theirs.size == 8192 && theirs[0] == AdbPairing.KEY)
        return String(theirs, 1, theirs.size - 1).substringBefore('\u0000')
    }

    /** One connection until it is closed. [secure] does the handshake, and throws if it does not know the key. */
    fun serve(input: InputStream, output: OutputStream, secure: () -> Pair<InputStream, OutputStream>) {
        var ins = DataInputStream(input)
        var out = output
        fun send(command: String, arg0: Int, arg1: Int, body: ByteArray = ByteArray(0)) {
            val word = word(command)
            out.write(ByteBuffer.allocate(24 + body.size).order(ByteOrder.LITTLE_ENDIAN).putInt(word).putInt(arg0).putInt(arg1).putInt(body.size)
                .putInt(body.sumOf { it.toInt() and 0xff }).putInt(word.inv()).put(body).array())
            out.flush()
        }
        var streams = 100
        while (true) {
            val head = try { ByteBuffer.wrap(ByteArray(24).also(ins::readFully)).order(ByteOrder.LITTLE_ENDIAN) } catch (_: EOFException) { return }
            val command = String(head.array(), 0, 4)
            val arg0 = head.getInt(4)
            val body = ByteArray(head.getInt(12)).also(ins::readFully)
            check(head.getInt(20) == head.getInt(0).inv())
            seen += "$command ${String(body)}".trim()
            when (command) {
                "CNXN" -> send("STLS", 0x01000000, 0)
                "STLS" -> {
                    val (secureInput, secureOutput) = secure()
                    ins = DataInputStream(secureInput)
                    out = secureOutput
                    send("CNXN", 0x01000001, 1024 * 1024, "device::ro.product.name=fake;ro.product.model=Fake;ro.product.device=fake;features=cmd".toByteArray())
                }
                "OPEN" -> {
                    val name = String(body).trimEnd('\u0000')
                    if (!name.startsWith("shell:")) {
                        send("CLSE", 0, arg0)
                    } else {
                        val stream = streams++
                        send("OKAY", stream, arg0)
                        val text = run(name.removePrefix("shell:"))
                        if (endsInTheMiddle) {
                            if (text.isNotEmpty()) send("WRTE", stream, arg0, text.toByteArray())
                            return
                        }
                        text.chunked(5).forEach { send("WRTE", stream, arg0, it.toByteArray()) } // more than one, and none is waited for
                        send("CLSE", stream, arg0)
                    }
                }
            }
        }
    }

    private fun word(text: String) = ByteBuffer.wrap(text.toByteArray()).order(ByteOrder.LITTLE_ENDIAN).int
}
