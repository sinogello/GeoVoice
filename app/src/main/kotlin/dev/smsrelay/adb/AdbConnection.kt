package dev.smsrelay.adb

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * The part of adb's protocol that it takes to run a command. [secure] turns the connection into a TLS one when the phone asks for that,
 * and returns its two streams.
 */
class AdbConnection(
    input: InputStream, private var output: OutputStream, private val socket: Closeable, secure: () -> Pair<InputStream, OutputStream>,
) : Closeable {
    private var input = DataInputStream(input)
    private var streams = 0

    init {
        write(CNXN, VERSION, MAX_BYTES, "host::".toByteArray())
        if (read().command != STLS) throw IOException("not a port for wireless debugging")
        write(STLS, TLS_VERSION, 0)
        val (secureInput, secureOutput) = secure()
        this.input = DataInputStream(secureInput)
        output = secureOutput
        // The phone checks our key only when the handshake is over for us. So if it does not know it, this is where it breaks off.
        if (read().command != CNXN) throw IOException("not adb")
    }

    /** Runs [command] in the shell and returns what it prints, errors as well. Blocks until its output is closed, or breaks off. */
    fun shell(command: String): String {
        val ours = ++streams
        val text = ByteArrayOutputStream()
        write(OPEN, ours, 0, "shell:$command\u0000".toByteArray())
        try {
            while (true) {
                val message = read()
                if (message.arg1 != ours) continue // of an earlier command
                when (message.command) {
                    OKAY -> Unit
                    WRTE -> {
                        text.write(message.body)
                        if (text.size() > MAX_TEXT) break
                        write(OKAY, ours, message.arg0)
                    }
                    CLSE -> {
                        // Without a number of its own the phone has not even opened it.
                        if (message.arg0 == 0) throw IOException("the phone runs no commands")
                        write(CLSE, ours, message.arg0)
                        break
                    }
                }
            }
        } catch (e: IOException) {
            // What it has said by then counts: there are phones whose service starts anew because of what calls.sh does.
            if (text.size() == 0) throw e
        }
        return text.toString("UTF-8").replace("\r\n", "\n") // it comes through a terminal
    }

    override fun close() = socket.close()

    private class Message(val command: Int, val arg0: Int, val arg1: Int, val body: ByteArray)

    private fun write(command: Int, arg0: Int, arg1: Int, body: ByteArray = ByteArray(0)) {
        val sum = body.sumOf { it.toInt() and 0xff } // Android 8 and later do not look at it
        output.write(
            ByteBuffer.allocate(HEAD_BYTES + body.size).order(ByteOrder.LITTLE_ENDIAN)
                .putInt(command).putInt(arg0).putInt(arg1).putInt(body.size).putInt(sum).putInt(command.inv()).put(body).array()
        )
        output.flush()
    }

    private fun read(): Message {
        val head = ByteBuffer.wrap(ByteArray(HEAD_BYTES).also(input::readFully)).order(ByteOrder.LITTLE_ENDIAN)
        val (command, arg0, arg1, size) = List(4) { head.int }
        head.int // the sum
        if (head.int != command.inv() || size !in 0..MAX_BYTES) throw IOException("not adb")
        return Message(command, arg0, arg1, ByteArray(size).also(input::readFully))
    }

    companion object {
        private const val HEAD_BYTES = 24
        private const val MAX_BYTES = 256 * 1024
        private const val MAX_TEXT = 1024 * 1024
        private const val VERSION = 0x01000000
        private const val TLS_VERSION = 0x01000000

        private val CNXN = word("CNXN")
        private val STLS = word("STLS")
        private val OPEN = word("OPEN")
        private val OKAY = word("OKAY")
        private val WRTE = word("WRTE")
        private val CLSE = word("CLSE")

        private fun word(text: String) = ByteBuffer.wrap(text.toByteArray()).order(ByteOrder.LITTLE_ENDIAN).int
    }
}
