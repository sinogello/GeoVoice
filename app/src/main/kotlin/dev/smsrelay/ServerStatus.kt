package dev.smsrelay

import org.json.JSONException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import javax.net.ssl.SSLException

/** How things stand between this phone and the server, in words for the owner. */
data class ServerStatus(
    val paired: Boolean = false,
    val rejected: Boolean = false,
    /** The app has crashed, so this part does nothing until then. */
    val quietUntil: Long? = null,
    val connected: Boolean = false,
    val problem: Throwable? = null,
    val counts: Store.Counts = Store.Counts(0, 0, 0),
) {
    fun text(zone: ZoneId = ZoneId.systemDefault()): String {
        val state = when {
            !paired -> return "还没有连接。连接后，收到的短信会出现在网页上，也能在网页上用这台手机发短信。"
            rejected -> "⚠️ 配对已失效，请在网页上重新添加这台手机"
            quietUntil != null -> "⚠️ 程序出过错，网页这部分先停到 ${TIME.format(Instant.ofEpochMilli(quietUntil).atZone(zone))}，这段时间收到的短信到时会补传"
            connected -> "✅ 已连接"
            problem != null -> "⚠️ 连不上：${why(problem)}，会自动重试"
            else -> "正在连接"
        }
        return listOfNotNull(
            state,
            "还有 ${counts.waiting} 条短信没有传到网页".takeIf { counts.waiting > 0 },
            "⚠️ 有 ${counts.refused} 条短信服务器不收，没有传到网页".takeIf { counts.refused > 0 },
            "⚠️ 没上传的短信太多，最早的 ${counts.lost} 条已经丢掉".takeIf { counts.lost > 0 },
        ).joinToString("\n")
    }

    companion object {
        private val TIME = DateTimeFormatter.ofPattern("HH:mm")

        fun why(e: Throwable): String = when (e) {
            is ServerException -> when (e.code) {
                429 -> "请求太多，服务器要求等一等"
                in 500..599 -> "服务器出错（HTTP ${e.code}）"
                else -> "服务器不接受这个请求（HTTP ${e.code}）"
            }
            is UnknownHostException -> "找不到服务器，请检查手机的网络和地址"
            is SocketTimeoutException -> "服务器没有回应"
            is ConnectException, is NoRouteToHostException -> "请检查手机的网络和地址"
            is SSLException -> "服务器的证书有问题"
            is JSONException -> "看不懂服务器的回答"
            else -> "连接中断（${e.javaClass.simpleName}）"
        }

        /** Why pairing did not work. */
        fun pairingFailed(e: Throwable): String = when ((e as? ServerException)?.code) {
            403 -> "配对码不对，或者已经过期。请看网页上现在显示的配对码。"
            429 -> "试的次数太多，请过 10 分钟再试。"
            404 -> "这个地址上没有 GeoVoice，或者服务器还没有更新。"
            else -> "连不上：${why(e)}。"
        }

        /** Why the server's address was not changed. */
        fun movingFailed(e: Throwable): String = when ((e as? ServerException)?.code) {
            401 -> "那边的服务器不认识这台手机。要换成另一个服务器，请先断开，再用那边网页上的配对码重新连接。"
            404 -> "这个地址上没有 GeoVoice。"
            else -> "连不上：${why(e)}。"
        }
    }
}
