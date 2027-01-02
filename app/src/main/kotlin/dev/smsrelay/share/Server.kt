package dev.smsrelay.share

import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.Socket
import java.net.URI
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/** The server has answered, but not as hoped. */
class Refused(val code: Int) : IOException("answer $code")

/** A connection that carries bytes both ways. [plain] lies below [top], if that is a TLS one. */
class Wire(private val plain: Socket, private val top: Socket = plain) : Closeable {
    val input: InputStream = top.getInputStream()
    private val output = top.getOutputStream()

    fun write(bytes: ByteArray, size: Int = bytes.size) {
        output.write(bytes, 0, size)
        output.flush()
    }

    /** Nothing more comes from here. What is on its way still arrives, and the other end can go on. */
    fun finish() = plain.shutdownOutput()

    /** First the lower one: TLS would say goodbye, and hang in that if the other end does not read. */
    override fun close() {
        runCatching { plain.close() }
        runCatching { top.close() }
    }
}

/** What the server is asked for sharing, over a [Way] and nothing else. HTTP by hand, because from the 101 on it is not HTTP any more. */
class Server(private val address: String, private val key: String, private val tls: () -> SSLSocketFactory) {
    /** A connection for one site. [session]: `<number>.<count>`. */
    fun connection(way: Way, session: String, mobile: Boolean, ms: Long, each: Long, sockets: Sockets): Wire {
        val answer = ask(
            way, "/share/phone", ms, each, sockets,
            "Connection: Upgrade", "Upgrade: $PROTOCOL", "Share-Session: $session", "Share-Via: ${if (mobile) "mobile" else "wifi"}",
        )
        if (answer.code != 101 || !answer.fields["upgrade"].equals(PROTOCOL, ignoreCase = true)) throw Refused(answer.code)
        return answer.wire
    }

    /** The address from which the server sees what comes this way. */
    fun whoami(way: Way, ms: Long, each: Long, sockets: Sockets): String {
        val answer = ask(way, "/share/whoami", ms, each, sockets, "Connection: close")
        answer.wire.use { wire ->
            if (answer.code != 200) throw Refused(answer.code)
            // Some proxies send even such a short text in chunks.
            val size = if ("transfer-encoding" in answer.fields) line(wire.input).substringBefore(';').toInt(16) else answer.fields["content-length"]?.toInt()
            val bytes = generateSequence { wire.input.read().takeIf { it != -1 } }.take(size?.coerceIn(0, MAX) ?: MAX)
            return bytes.joinToString("") { it.toChar().toString() }.trim().also { if (!ADDRESS.matches(it)) throw IOException("no address") }
        }
    }

    private class Answer(val code: Int, val fields: Map<String, String>, val wire: Wire)

    private fun ask(way: Way, path: String, ms: Long, each: Long, sockets: Sockets, vararg fields: String): Answer {
        val url = URI(address)
        val host = url.host.removeSurrounding("[", "]")
        val safe = url.scheme != "http"
        val port = if (url.port != -1) url.port else if (safe) 443 else 80
        val plain = way.connect(host, port, ms, each, sockets)
        plain.tcpNoDelay = true
        val wire = if (safe) Wire(plain, safe(plain, host, port)) else Wire(plain)
        val head = listOf("GET $path HTTP/1.1", "Host: ${url.rawAuthority}", "Authorization: Bearer $key", *fields, "", "")
        wire.write(head.joinToString("\r\n").toByteArray())
        return answer(wire)
    }

    /** That the certificate is for this very address is only checked if one asks for it. Without that any certificate will do, whoever has it. */
    private fun safe(plain: Socket, host: String, port: Int): SSLSocket {
        val name = if (':' in host) InetAddress.getByName(host).hostAddress else host // as Android writes it when it compares
        val socket = tls().createSocket(plain, name, port, true) as SSLSocket
        socket.sslParameters = socket.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
        socket.startHandshake()
        return socket
    }

    private fun answer(wire: Wire): Answer {
        val code = Regex("HTTP/1\\.[01] (\\d{3})( .*)?").matchEntire(line(wire.input))?.groupValues?.get(1)?.toInt() ?: throw IOException("not HTTP")
        val fields = HashMap<String, String>()
        while (true) {
            val line = line(wire.input)
            if (line.isEmpty()) return Answer(code, fields, wire)
            if (fields.size == MAX) throw IOException("too long")
            fields[line.substringBefore(':').lowercase()] = line.substringAfter(':').trim()
        }
    }

    /** Byte by byte: what comes after the head is not ours to take. */
    private fun line(input: InputStream): String {
        val line = StringBuilder()
        while (true) {
            val byte = input.read()
            if (byte == '\n'.code) return line.toString().trimEnd('\r')
            if (byte == -1 || line.length == 8192) throw IOException("not HTTP")
            line.append(byte.toChar())
        }
    }

    private companion object {
        const val PROTOCOL = "geovoice-share"
        const val MAX = 100
        val ADDRESS = Regex("[0-9a-fA-F.:]{2,45}")
    }
}
