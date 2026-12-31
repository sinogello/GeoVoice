package dev.callbridge

import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.IceCandidateErrorEvent
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnection.PeerConnectionState
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.util.concurrent.CopyOnWriteArrayList

/** The answering end of one WebRTC connection, with its own factory and audio device. Used on the executor only. */
class RtcSession(
    private val callId: String,
    servers: List<IceServer>,
    private val audio: CallAudio,
    private val limits: Limits,
    private val post: (() -> Unit) -> Unit,
    private val send: (String) -> Unit,
) : Media {
    @Volatile private var closed = false
    @Volatile private var relay = false
    private val negotiation = Negotiation(::negotiate, send)
    private var answered = false
    private var ready = false       // the offer has been applied, candidates can be added
    private val early = mutableListOf<Candidate>()

    private val factory = PeerConnectionFactory.builder()
        .setOptions(PeerConnectionFactory.Options().apply {
            disableNetworkMonitor = true        // it needs an app
            networkIgnoreMask = PeerConnectionFactory.Options.ADAPTER_TYPE_LOOPBACK
        })
        .setAudioDeviceModule(audio.module)
        .createPeerConnectionFactory()
    private val source = factory.createAudioSource(MediaConstraints().apply {
        // The line is already clean, and there is no loudspeaker that could echo.
        for (key in listOf("googEchoCancellation", "googAutoGainControl", "googNoiseSuppression", "googHighpassFilter"))
            mandatory += MediaConstraints.KeyValuePair(key, "false")
    })
    // Disabled until the call is up: WebRTC would start recording for it right away.
    private val track = factory.createAudioTrack("phone", source).apply { setEnabled(false) }
    private val pc: PeerConnection

    init {
        val config = PeerConnection.RTCConfiguration(servers.map {
            PeerConnection.IceServer.builder(it.urls)
                .setUsername(it.username.orEmpty()).setPassword(it.credential.orEmpty()).createIceServer()
        })
        config.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        pc = checkNotNull(factory.createPeerConnection(config, Events())) { "no PeerConnection" }
        pc.setAudioRecording(false)
        pc.setAudioPlayout(false)
        pc.addTrack(track, listOf("phone"))
    }

    /** The page may offer again during the call, to move the connection to another network. */
    override fun offer(sdp: String) = negotiation.offer(sdp)

    private fun negotiate(sdp: String) {
        ready = false
        pc.setRemoteDescription(step {
            ready = true
            early.forEach(::add)
            early.clear()
            pc.createAnswer(step { answer ->
                pc.setLocalDescription(step {
                    answered = true
                    negotiation.answer(Messages.answer(callId, answer!!.description))
                }, answer)
            }, MediaConstraints())
        }, SessionDescription(SessionDescription.Type.OFFER, sdp))
    }

    override fun candidate(c: Candidate) {
        if (ready) add(c) else early += c
    }

    private fun add(c: Candidate) {
        pc.addIceCandidate(IceCandidate(c.mid, c.line, c.sdp))
    }

    override fun silence() = audio.silence()

    override fun openAudio() {
        track.setEnabled(true)
        audio.open(play = pc::setAudioPlayout, record = pc::setAudioRecording)
    }

    override fun answered() = audio.answered()
    override fun check() = audio.check()
    override fun muteMic(muted: Boolean) = audio.muteMic(muted)
    override fun micMuted() = audio.micMuted()

    override fun stats(): String {
        pc.getStats { relay = it.relayed() }        // arrives later, in time for the next message
        return Messages.stats(callId, audio.up.take(), audio.down.take(), relay)
    }

    override fun close() {
        closed = true
        pc.dispose()
        track.dispose()
        source.dispose()
        factory.dispose()
        audio.module.release()
        audio.closed()
    }

    override fun restore() = audio.restore()

    /** One step of a negotiation: goes on on the executor. The library's error texts can quote the SDP, so they stay out of the log. */
    private fun step(next: (SessionDescription?) -> Unit) = object : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription?) = go { next(description) }
        override fun onSetSuccess() = go { next(null) }
        override fun onCreateFailure(error: String?) = go(::failed)
        override fun onSetFailure(error: String?) = go(::failed)
        private fun go(task: () -> Unit) = post { if (!closed) task() }
    }

    private fun failed() {
        Log.line("WebRTC 协商失败")
        if (!answered) limits.rtcFailed()       // a later offer that fails leaves the connection as it is
        negotiation.failed()
    }

    private inner class Events : PeerConnection.Observer {
        private val errors = mutableSetOf<Int>()

        override fun onConnectionChange(state: PeerConnectionState) {
            if (closed) return
            Log.line("WebRTC ${state.name.lowercase()}")
            when (state) {
                PeerConnectionState.CONNECTED -> limits.rtcUp()
                PeerConnectionState.FAILED -> limits.rtcFailed()
                PeerConnectionState.CONNECTING, PeerConnectionState.DISCONNECTED -> limits.rtcDown()
                else -> Unit
            }
        }

        override fun onIceCandidate(c: IceCandidate) {
            if (!closed) negotiation.say(Messages.ice(callId, Candidate(c.sdp, c.sdpMid, c.sdpMLineIndex)))
        }

        override fun onIceCandidateError(e: IceCandidateErrorEvent) {
            if (errors.add(e.errorCode)) Log.line("STUN/TURN 出错，代码 ${e.errorCode}")
        }

        override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {}
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
        override fun onAddStream(stream: MediaStream?) {}
        override fun onRemoveStream(stream: MediaStream?) {}
        override fun onDataChannel(channel: DataChannel?) {}
        override fun onRenegotiationNeeded() {}
    }
}

/**
 * One offer after the other, and all that was said to the last one. If that comes again, the connection to the server was away, and
 * nobody knows what has got lost with it: then all of it is said again, and nothing is negotiated a second time.
 */
class Negotiation(private val apply: (String) -> Unit, private val send: (String) -> Unit) {
    private var current: String? = null
    private var next: String? = null
    private var open = false        // the current one has not been answered yet
    private val said = CopyOnWriteArrayList<String>()

    fun offer(sdp: String) {
        if (sdp == current) return said.forEach(send)
        if (open) {
            next = sdp
            return
        }
        current = sdp
        open = true
        said.clear()
        apply(sdp)
    }

    /** Something about the current one: its answer, or a candidate of ours. Those come from a thread of WebRTC. */
    fun say(message: String) {
        said += message
        send(message)
    }

    /** With another offer waiting, the page has no use for the answer to this one, and would take it for the other's. */
    fun answer(message: String) {
        if (next == null) say(message)
        done()
    }

    /** It may come again. */
    fun failed() {
        current = null
        done()
    }

    private fun done() {
        open = false
        next?.let {
            next = null
            offer(it)
        }
    }
}

/** Whether the audio takes the detour over the TURN server, at either end. */
fun RTCStatsReport.relayed(): Boolean {
    val pair = statsMap.values.firstOrNull { it.type == "transport" }?.members?.get("selectedCandidatePairId") ?: return false
    val ends = statsMap[pair]?.members ?: return false
    return listOf("localCandidateId", "remoteCandidateId").any { statsMap[ends[it]]?.members?.get("candidateType") == "relay" }
}
