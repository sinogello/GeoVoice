package dev.callbridge

import android.media.AudioManager
import android.media.AudioManager.STREAM_VOICE_CALL
import android.os.Build
import android.os.SystemClock

/*
 * The phone itself stays silent during a bridged call. That takes two switches: one for the called party's voice, and which one
 * that is depends on the chip, and one for Android's own tones. All three were measured with the phone's own microphone, on a
 * Redmi K60 Pro and a Pixel 11 Pro.
 */

/**
 * The called party's voice goes from the modem straight to the speaker, and even volume 0 only makes it quieter. But Qualcomm's
 * driver can mute it, behind the point where it is recorded. It remembers that for every later call, so it has to be undone.
 */
fun AudioManager.muteVoice(on: Boolean) = setParameters("device_mute=$on;direction=rx")

/**
 * Other drivers do not know that. On such a phone an audio mode of our own lies on top of Telecom's during the call: the one for a
 * call that is passed on to another device. Android itself then takes the speakers and the microphone off the call, and leaves it
 * to whoever records it and plays into it. Nothing stays behind, the mode goes with the process that has set it. It hides what
 * Telecom has set, see [ShellContext.mode].
 */
val ownMode = Build.HARDWARE != "qcom"

/**
 * The tones that Android plays into a call. They are muted in the audio policy, without telling the rest of the system: Telecom
 * takes a muted stream for a mistake, and overwrites the volume that the owner has set. The price is that it comes undone
 * whenever the volume or the audio mode is set. A tone still slips through for the first 40 ms. False if it did not work.
 */
fun AudioManager.muteTones(on: Boolean): Boolean {
    val (volume, setVolume) = policy ?: return false
    val mute = on || isStreamMute(STREAM_VOICE_CALL)
    return try {
        speakers.count { setVolume.invoke(null, STREAM_VOICE_CALL, volume.invoke(null, STREAM_VOICE_CALL, it), mute, it) != 0 } == 0
    } catch (e: ReflectiveOperationException) {
        false
    }
}

/** Undoes what [CallAudio] has changed. */
fun ShellContext.putBack(micMuted: Boolean?, silenced: Boolean) {
    audio.setParameters(CallAudio.INCALL_MUSIC_OFF)
    if (silenced) {
        sitOutEndTone()
        audio.muteTones(false)
        audio.muteVoice(false)
    }
    if (micMuted != null) audio.isMicrophoneMute = micMuted
}

/**
 * Telecom plays it for a second, or for four if the line was busy, and leaves the audio in call mode for so long. But as soon as
 * somebody else has a call, or is being called, they need the sound. No tone is started then, though the rest of one can be heard.
 */
private fun ShellContext.sitOutEndTone() {
    val start = SystemClock.elapsedRealtime()
    var playing = start
    while (!inCall()) {
        val t = SystemClock.elapsedRealtime()
        if (callModeWanted()) playing = t
        if (t - playing >= 300 || t - start >= 5_000) return
        audio.muteTones(true)
        Thread.sleep(50)
    }
}

/** android.media.AudioSystem, which is hidden: the earpiece and the loudspeaker, and what reads and sets the volume for one of them. */
private val speakers = listOf(1, 2)
private val policy = try {
    val int = Int::class.javaPrimitiveType
    Class.forName("android.media.AudioSystem").let {
        it.getMethod("getStreamVolumeIndex", int, int) to
            it.getMethod("setStreamVolumeIndexAS", int, int, Boolean::class.javaPrimitiveType, int)
    }
} catch (e: ReflectiveOperationException) {
    null
}
