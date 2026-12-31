package dev.callbridge

import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.SystemClock
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.LockSupport

/**
 * The audio of one call. The called party is recorded from VOICE_DOWNLINK. The caller's voice is played by an ordinary
 * media track whose preferred device is the telephony output, which leads into the modem.
 */
class CallAudio(
    private val context: ShellContext, private val test: Boolean, micMuted: Boolean, private val guard: GuardLink,
) {
    val up = Meter()
    val down = Meter()

    private val am = context.audio
    private var micWanted = micMuted || ownMode     // with that the microphone is off the call in any case
    /**
     * A test on a phone with [ownMode]: without a call its modem takes and gives nothing, so the echo has to go past it. It plays
     * without a sound and records the muted microphone, only because WebRTC needs a clock for both.
     */
    private val detour = test && ownMode
    private val echo = EchoLine()
    private val pace = Pace()
    private val playedFrames = AtomicInteger()
    private val recordStarts = AtomicInteger()
    @Volatile private var recordedAt = 0L
    @Volatile private var soundAt = 0L          // the last time that there was more than zeros in it
    @Volatile private var trackFailed = false

    private lateinit var play: (Boolean) -> Unit
    private lateinit var record: (Boolean) -> Unit
    private var open = false
    private var silencedAt: Long? = null
    private var micBefore: Boolean? = null
    private var answeredAt: Long? = null
    private var checkAt = 0L
    private var recorderAt = 0L
    private var recorderFailed = false
    private var recorderRestarts = 0
    private var routeAt = Long.MAX_VALUE        // not before something is played
    private var routeMisses = 0
    private var routed = false
    private var trackAt = 0L                    // the last time that it was started again
    private var speedAt = Long.MAX_VALUE
    private var oddSpeed = false

    val module: JavaAudioDeviceModule = JavaAudioDeviceModule.builder(context)
        .setAudioSource(if (detour) MediaRecorder.AudioSource.MIC else MediaRecorder.AudioSource.VOICE_DOWNLINK)
        .setInputSampleRate(RATE)
        .setOutputSampleRate(RATE)
        .setUseStereoOutput(true)       // the output into the modem takes nothing else
        .setUseHardwareAcousticEchoCanceler(false)
        .setUseHardwareNoiseSuppressor(false)
        .setAudioAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
        )
        .setAudioTrackStateCallback(object : JavaAudioDeviceModule.AudioTrackStateCallback {
            override fun onWebRtcAudioTrackStart() = routeIntoModem()       // before the first sample is written
            override fun onWebRtcAudioTrackStop() {}
        })
        .setAudioRecordStateCallback(object : JavaAudioDeviceModule.AudioRecordStateCallback {
            override fun onWebRtcAudioRecordStart() { recordStarts.incrementAndGet() }
            override fun onWebRtcAudioRecordStop() {}
        })
        .setAudioTrackErrorCallback(object : JavaAudioDeviceModule.AudioTrackErrorCallback {
            override fun onWebRtcAudioTrackInitError(message: String?) = playFailed(message)
            override fun onWebRtcAudioTrackStartError(code: JavaAudioDeviceModule.AudioTrackStartErrorCode?, message: String?) =
                playFailed(message)
            override fun onWebRtcAudioTrackError(message: String?) = playFailed(message)
        })
        .setAudioRecordErrorCallback(object : JavaAudioDeviceModule.AudioRecordErrorCallback {
            override fun onWebRtcAudioRecordInitError(message: String?) = Log.line("录音打不开：$message")
            override fun onWebRtcAudioRecordStartError(code: JavaAudioDeviceModule.AudioRecordStartErrorCode?, message: String?) =
                Log.line("录音启动不了：$message")
            override fun onWebRtcAudioRecordError(message: String?) = Log.line("录音中断：$message")
        })
        .setPlaybackSamplesReadyCallback { played(it.data) }
        .setAudioBufferCallback { buffer, _, _, _, bytes, time -> recorded(buffer, bytes); time }
        .createAudioDeviceModule()

    /**
     * See [Media.silence]. Once a second is enough for the driver: it only forgets when it crashes. The microphone cannot wait for
     * [open], a second after a call has been answered here: until then whoever calls would hear the room. Telecom switches it on
     * with the answer.
     */
    fun silence() {
        val t = now()
        val last = silencedAt
        if (last == null) {
            guard.tell("silenced")
            micBefore = am.isMicrophoneMute
            guard.tell("mic $micBefore")
        }
        if (last == null || t - last >= 1_000) {
            am.muteVoice(true)
            silencedAt = t
        }
        if (micWanted && !am.isMicrophoneMute) am.isMicrophoneMute = true
        if (ownMode && !test) context.redirect(true)        // a call during a test is somebody else's
        if (!am.muteTones(true) && last == null) Log.line("手机自己的提示音关不掉")
    }

    /**
     * The phone has to be in a call already, except in test mode, which borrows the audio mode. Recording starts at once,
     * for the ringback tone, playing with the answer.
     */
    fun open(play: (Boolean) -> Unit, record: (Boolean) -> Unit) {
        this.play = play
        this.record = record
        open = true
        if (test && !detour) {
            am.mode = AudioManager.MODE_IN_CALL
            waitFor(1_000) { am.mode == AudioManager.MODE_IN_CALL }
        }
        am.isMicrophoneMute = micWanted
        if (test || answeredAt != null) startPlaying()
        restartRecorder()
    }

    fun answered() {
        answeredAt = now()
        if (!open || test) return
        startPlaying()
        // Nothing but zeros so far: it may have been opened before there was a voice path, and would stay deaf. A new one takes 80 ms.
        if (soundAt < recorderAt) restartRecorder()
    }

    /** Only in an active call has this way into the modem been proven. Should it stay silent otherwise, nothing here would notice. */
    private fun startPlaying() {
        am.setParameters(INCALL_MUSIC_ON)       // before the track exists: it decides where the track may go
        play(true)
        speedAt = now()
        routeAt = speedAt + 1_000
    }

    fun muteMic(muted: Boolean) {
        micWanted = muted || ownMode
        if (open) am.isMicrophoneMute = micWanted
    }

    fun micMuted() = ownMode || am.isMicrophoneMute

    /**
     * See [Media.check]. The microphone is muted again and again, even if it is said to be: Telecom and the call screen set it too.
     * When a call moves between earpiece and loudspeaker, the track that carries the caller's voice can die. That cannot wait for
     * the next second.
     */
    fun check(): String? {
        val t = now()
        if (t < checkAt && !(trackFailed && t >= trackAt + 1_000)) return null
        checkAt = t + 1_000
        if (micWanted) am.isMicrophoneMute = true
        checkSpeed(t)
        checkRecorder(t)
        return checkRoute(t)
    }

    /** For the log only. If the modem does not take the voice in real time, the called party hears it in pieces. */
    private fun checkSpeed(t: Long) {
        if (t - speedAt < 1_000) return
        val speed = playedFrames.getAndSet(0) * 1000.0 / RATE / (t - speedAt)
        speedAt = t
        val odd = speed !in 0.8..1.25
        if (odd || oddSpeed) Log.line("上行速度是正常的 %.2f 倍".format(speed))
        oddSpeed = odd
    }

    /** After WebRTC has let go of the audio. */
    fun closed() {
        if (open) am.setParameters(INCALL_MUSIC_OFF)
    }

    /** See [Media.restore]. */
    fun restore() {
        if (silencedAt == null) return          // that comes first, so nothing has been changed
        if (open && test && !detour) am.mode = AudioManager.MODE_NORMAL     // or it would be taken for an end tone
        context.putBack(micBefore, silenced = true)
        context.redirect(false)                 // last: it keeps the end tone off the speakers as well
        silencedAt = null
        open = false
        guard.tell("restored")
    }

    /**
     * Opened while the phone was still dialling, a recorder can miss the call: no data at all, or only zeros since the answer.
     * Later on zeros can be a silent line as well, so then it gets more time.
     */
    private fun checkRecorder(t: Long) {
        if (soundAt > recorderAt) recorderRestarts = 0
        val stalled = recorderFailed || t - recordedAt >= 3_000
        val deaf = !test && answeredAt.let {
            it != null && t - maxOf(it, recorderAt, soundAt) >= if (soundAt < it + 1_000) 2_000 else 10_000
        }
        if (!stalled && !deaf || recorderRestarts >= 5) return
        recorderRestarts++
        Log.line(if (stalled) "录音没有数据，重新打开" else "录音里只有静音，重新打开")
        restartRecorder()
    }

    /**
     * WebRTC may have created its recorder before the call, and that one stays silent. So only a new one counts. A hang-up has to
     * wait for this, so it does not try for long, and [checkRecorder] goes on.
     */
    private fun restartRecorder() {
        val giveUpAt = now() + 1_500
        do {
            val old = inner("audioInput", "audioRecord")
            record(false)
            // If it could not start, WebRTC does not tell it to stop either, and the next start would fail for good, or crash.
            holder("audioInput").let { it.javaClass.getDeclaredMethod("stopRecording").apply { isAccessible = true }.invoke(it) }
            val starts = recordStarts.get()
            record(true)
            recorderFailed = !waitFor(giveUpAt - now()) { recordStarts.get() != starts } || inner("audioInput", "audioRecord") === old
            recorderAt = now()
            recordedAt = recorderAt
        } while (recorderFailed && now() < giveUpAt)
        if (recorderFailed) Log.line("录音没能重新打开")
    }

    private fun checkRoute(t: Long): String? {
        if (trackFailed) {
            trackFailed = false
            restartTrack()
            routeAt = t + 1_000
            if (detour && ++routeMisses == ROUTE_TRIES) return "回声测试放不出声音"
        }
        if (detour || t < routeAt) return null
        if (Shell.run("dumpsys", "media.audio_flinger")?.let { Dumps.uplinkRunning(it.text) } == true) {
            if (!routed) Log.line("上行已接入通话线路")
            routed = true
            routeMisses = 0
            routeAt = t + 30_000
            return null
        }
        routed = false
        routeMisses++
        routeAt = t + if (routeMisses < ROUTE_TRIES) 1_000 else 30_000
        if (routeMisses % 3 == 0) restartTrack()
        return if (routeMisses == ROUTE_TRIES) "上行没有接入通话线路，对方可能听不到" else null
    }

    private fun restartTrack() {
        trackAt = now()
        play(false)
        am.setParameters(INCALL_MUSIC_ON)       // the audio server may have restarted, and forgotten it
        play(true)
    }

    private fun routeIntoModem() {
        val track = inner("audioOutput", "audioTrack") as? AudioTrack
        if (detour) {
            track?.setVolume(0f)
            return
        }
        val modem = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull { it.type == AudioDeviceInfo.TYPE_TELEPHONY }
        if (modem == null || track?.setPreferredDevice(modem) != true) Log.line("播放没有接到通话线路上")
    }

    private fun playFailed(message: String?) {
        Log.line("播放出错：$message")
        trackFailed = true
    }

    private fun played(bytes: ByteArray) {
        val pcm = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        up.add(pcm)
        playedFrames.addAndGet(pcm.limit() / 2)
        if (!test) return
        echo.put(pcm)
        // Only a call paces the output into the modem. Without one it takes almost twice as much as there is.
        LockSupport.parkNanos(pace.waitNs(pcm.limit() / 2 * 1_000_000_000L / RATE))
    }

    /** Runs before WebRTC sees the samples, so in test mode the echo can take their place. */
    private fun recorded(buffer: ByteBuffer, bytes: Int) {
        val view = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        view.clear()
        view.limit(bytes)
        val pcm = view.asShortBuffer()
        if (test) echo.take(pcm)
        recordedAt = now()
        if (down.add(pcm) > 0) soundAt = recordedAt
    }

    /** The library does not hand out its AudioRecord and AudioTrack. */
    private fun holder(side: String) = JavaAudioDeviceModule::class.java.getField(side).get(module)!!

    private fun inner(side: String, field: String): Any? =
        holder(side).let { it.javaClass.getDeclaredField(field).apply { isAccessible = true }.get(it) }

    private fun waitFor(ms: Long, done: () -> Boolean): Boolean {
        val start = now()
        while (!done()) {
            if (now() - start >= ms) return false
            Thread.sleep(20)
        }
        return true
    }

    private fun now() = SystemClock.elapsedRealtime()

    companion object {
        const val INCALL_MUSIC_ON = "incall_music_enabled=true"
        const val INCALL_MUSIC_OFF = "incall_music_enabled=false"
        private const val RATE = 48_000
        private const val ROUTE_TRIES = 8
    }
}
