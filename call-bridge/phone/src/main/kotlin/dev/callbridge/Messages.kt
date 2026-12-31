package dev.callbridge

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import kotlin.math.roundToInt

class IceServer(val urls: List<String>, val username: String?, val credential: String?)
data class Candidate(val sdp: String, val mid: String, val line: Int)
/**
 * A SIM that can make calls. [id]: its subscription id, which is also what Telecom calls its account. [number]: empty if the phone
 * does not know it. [country]: where the SIM is from, like `hk`.
 */
data class Sim(val id: Int, val slot: Int, val label: String, val number: String = "", val country: String = "")

/** What the server may ask for. */
sealed interface Inbound {
    val callId: String

    /** [sim]: the [Sim.id] to call with. Null if the page does not name one. */
    class Start(
        override val callId: String, val number: String, val test: Boolean, val micMuted: Boolean, val iceServers: List<IceServer>,
        val sim: Int? = null,
    ) : Inbound
    /** Take the call that rings. */
    class Answer(override val callId: String, val iceServers: List<IceServer>) : Inbound
    /** The phone need not ring any more. */
    class Silence(override val callId: String) : Inbound
    class HangUp(override val callId: String, val reason: String) : Inbound
    /** It knows of the missed call now. */
    class Noted(override val callId: String) : Inbound
    class PhoneMic(override val callId: String, val muted: Boolean) : Inbound
    class Offer(override val callId: String, val sdp: String) : Inbound
    class Ice(override val callId: String, val candidate: Candidate) : Inbound
}

object Messages {
    private val iceUrl = Regex("(stun|turn)s?:.+")
    private val reason = Regex("[a-z_]{1,32}")
    private const val NO_SIM = -1       // no SIM has this id, so the call is turned down

    /** Null for anything unknown or malformed. The exceptions quote their input, so they must not be logged. */
    fun parse(text: String): Inbound? {
        val m = try { JSONObject(text) } catch (e: JSONException) { return null }
        val id = m.text("callId")?.ifEmpty { null } ?: return null
        return when (m.text("type")) {
            "call.start" -> when (m.text("mode")) {
                "sim" -> Inbound.Start(
                    id, m.text("number") ?: "", false, m.opt("phoneMicMuted") == true, iceServers(m),
                    sim = if (m.isNull("sim")) null else m.opt("sim") as? Int ?: NO_SIM,
                )
                "test" -> Inbound.Start(id, "", true, m.opt("phoneMicMuted") == true, iceServers(m))
                else -> null
            }
            "call.answer" -> Inbound.Answer(id, iceServers(m))
            "call.silence" -> Inbound.Silence(id)
            "call.hangup" -> Inbound.HangUp(id, m.text("reason")?.takeIf(reason::matches) ?: "local_hangup")
            "call.noted" -> Inbound.Noted(id)
            "call.phoneMic" -> (m.opt("muted") as? Boolean)?.let { Inbound.PhoneMic(id, it) }
            "rtc.offer" -> m.text("sdp")?.let { Inbound.Offer(id, it) }
            "rtc.ice" -> (m.opt("candidate") as? JSONObject)?.let { c ->
                val sdp = c.text("candidate")?.ifEmpty { null } ?: return null
                Inbound.Ice(id, Candidate(sdp, c.text("sdpMid") ?: "", (c.opt("sdpMLineIndex") as? Number)?.toInt() ?: 0))
            }
            else -> null
        }
    }

    // Not optString: Android's version turns a JSON null into the text "null".
    private fun JSONObject.text(key: String) = opt(key) as? String

    private fun iceServers(m: JSONObject): List<IceServer> {
        val list = m.opt("iceServers") as? JSONArray ?: return emptyList()
        return (0 until list.length()).mapNotNull { i ->
            val s = list.opt(i) as? JSONObject ?: return@mapNotNull null
            val urls = when (val u = s.opt("urls")) {
                is String -> listOf(u)
                is JSONArray -> (0 until u.length()).mapNotNull { u.opt(it) as? String }
                else -> emptyList()
            }.filter(iceUrl::matches)
            if (urls.isEmpty()) null else IceServer(urls, s.text("username"), s.text("credential"))
        }
    }

    fun hello(model: String, version: String, sims: List<Sim>, busy: Boolean) = json(
        "phone.hello", "model" to model, "version" to version, "busy" to busy,
        "sims" to JSONArray(sims.map {
            JSONObject().put("id", it.id).put("slot", it.slot).put("label", it.label).put("number", it.number).put("country", it.country)
        }),
        "can" to JSONArray(listOf("incoming")),
    )

    /** [sim]: the [Sim.id] that is called, left out if nobody knows it. [at]: when it began to ring. [missed]: nobody has taken it. */
    fun incoming(callId: String, number: String, sim: Int?, at: Long, missed: Boolean) =
        json(if (missed) "call.missed" else "call.incoming", "callId" to callId, "number" to number, "sim" to sim, "at" to at)

    fun state(callId: String, state: CallState, reason: String? = null, activeAt: Long? = null) =
        json("call.state", "callId" to callId, "state" to state.wire, "reason" to reason, "activeAt" to activeAt)

    fun phoneMic(callId: String, muted: Boolean) = json("call.phoneMic", "callId" to callId, "muted" to muted)

    fun stats(callId: String, up: Double, down: Double, relay: Boolean) =
        json("call.stats", "callId" to callId, "upLevel" to short(up), "downLevel" to short(down), "relay" to relay)

    fun answer(callId: String, sdp: String) = json("rtc.answer", "callId" to callId, "sdp" to sdp)

    fun ice(callId: String, c: Candidate) = json(
        "rtc.ice", "callId" to callId,
        "candidate" to JSONObject().put("candidate", c.sdp).put("sdpMid", c.mid).put("sdpMLineIndex", c.line),
    )

    private fun short(level: Double) = (level * 1000).roundToInt() / 1000.0

    private fun json(type: String, vararg fields: Pair<String, Any?>): String {
        val m = JSONObject().put("type", type)
        for ((key, value) in fields) if (value != null) m.put(key, value)
        return m.toString()
    }
}
