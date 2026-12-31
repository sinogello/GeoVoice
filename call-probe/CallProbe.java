import android.content.AttributionSource;
import android.content.Context;
import android.content.ContextWrapper;
import android.media.*;
import android.os.Looper;
import android.os.Process;
import java.io.*;
import java.lang.reflect.*;
import java.nio.file.*;

/** Runs as the adb shell uid. "check" never touches a call; "run" bridges audio on the call that is already active. */
public class CallProbe {
    static class ShellContext extends ContextWrapper {
        ShellContext(Context b) { super(b); }
        @Override public String getPackageName() { return "com.android.shell"; }
        @Override public String getOpPackageName() { return "com.android.shell"; }
        @Override public AttributionSource getAttributionSource() {
            return new AttributionSource.Builder(Process.myUid()).setPackageName("com.android.shell").build();
        }
        @Override public Context getApplicationContext() { return this; }
    }

    static Context context() throws Exception {
        Class<?> at = Class.forName("android.app.ActivityThread");
        Constructor<?> c = at.getDeclaredConstructor(); c.setAccessible(true);
        Object t = c.newInstance();
        Field cur = at.getDeclaredField("sCurrentActivityThread"); cur.setAccessible(true); cur.set(null, t);
        Field sys = at.getDeclaredField("mSystemThread"); sys.setAccessible(true); sys.setBoolean(t, true);
        return new ShellContext((Context) at.getDeclaredMethod("getSystemContext").invoke(t));
    }

    static void log(String s) { System.out.println(s); System.out.flush(); }

    /** Media usage plus an explicit Telephony Tx device is what makes AudioPolicyManager pick the in-call-music output. */
    static AudioTrack uplink(AudioManager am, AudioFormat f) {
        AudioDeviceInfo tx = null;
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) if (d.getType() == AudioDeviceInfo.TYPE_TELEPHONY) tx = d;
        if (tx == null) throw new IllegalStateException("no Telephony Tx device");
        AudioTrack t = new AudioTrack.Builder().setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setAudioFormat(f).setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(4 * AudioTrack.getMinBufferSize(48000, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT)).build();
        log("preferred device set=" + t.setPreferredDevice(tx));
        return t;
    }

    static int pos(AudioTrack t) { try { return t.getPlaybackHeadPosition(); } catch (IllegalStateException e) { return -1; } }

    /** Prints which Telephony Tx output thread is awake. */
    static void dump() throws Exception {
        java.lang.Process p = new ProcessBuilder("dumpsys", "media.audio_flinger").redirectErrorStream(true).start();
        String standby = "", dev = "";
        try (BufferedReader b = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
            for (String l; (l = b.readLine()) != null; ) {
                if (l.contains("Standby: ")) standby = l.trim();
                else if (l.contains("Output devices:")) dev = l;
                else if (l.contains("AudioStreamOut:") && dev.contains("TELEPHONY_TX")) log("  Telephony Tx output " + l.replaceAll(".*flags", "flags") + " " + standby);
            }
        }
    }

    static double rms(byte[] b, int n) {
        double sum = 0; int k = n / 2;
        for (int i = 0; i + 1 < n; i += 2) { int v = (short) ((b[i] & 255) | (b[i + 1] << 8)); sum += (double) v * v; }
        return k == 0 ? 0 : Math.sqrt(sum / k);
    }

    public static void main(String[] a) {
        int code = 0;
        try { go(a); } catch (Throwable e) {
            Throwable r = e instanceof InvocationTargetException && e.getCause() != null ? e.getCause() : e;
            log("ERROR " + r); r.printStackTrace(System.out); code = 1;
        }
        System.out.flush(); System.exit(code);
    }

    static void go(String[] a) throws Exception {
        Looper.prepareMainLooper();
        Context ctx = context();
        AudioManager am = (AudioManager) AudioManager.class.getDeclaredConstructor(Context.class).newInstance(ctx);
        log("uid=" + Process.myUid() + " mode=" + am.getMode() + " interceptable="
                + AudioManager.class.getMethod("isPstnCallAudioInterceptable").invoke(am));
        AudioFormat out = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(48000).setChannelMask(AudioFormat.CHANNEL_OUT_STEREO).build();
        AudioFormat in = new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_IN_MONO).build();
        Method up = AudioManager.class.getMethod("getCallUplinkInjectionAudioTrack", AudioFormat.class);
        Method down = AudioManager.class.getMethod("getCallDownlinkExtractionAudioRecord", AudioFormat.class);
        if (a[0].equals("route")) {
            // No call involved: borrow the in-call audio mode for a moment to see which output gets picked.
            am.setMode(AudioManager.MODE_IN_CALL);
            try {
                Thread.sleep(400); log("mode=" + am.getMode());
                am.setParameters("incall_music_enabled=true");
                AudioTrack t = uplink(am, out); t.play();
                byte[] sil = new byte[48000 * 4 / 50];
                for (int i = 0; i < 60; i++) { int n = t.write(sil, 0, sil.length); if (n < 0) { log("write " + n); break; } }
                AudioDeviceInfo d = t.getRoutedDevice();
                log("routed type=" + (d == null ? "null" : d.getType()) + " played=" + t.getPlaybackHeadPosition());
                dump(); t.stop(); t.release();
            } finally { am.setParameters("incall_music_enabled=false"); am.setMode(AudioManager.MODE_NORMAL); }
            Thread.sleep(300); log("mode restored=" + am.getMode());
            return;
        }
        if (a[0].equals("check")) {
            for (Object[] x : new Object[][]{{"uplink", up, out}, {"downlink", down, in}}) {
                try { log(x[0] + " " + ((Method) x[1]).invoke(am, x[2])); }
                catch (InvocationTargetException e) { log(x[0] + " -> " + e.getCause()); }
            }
            return;
        }
        // run <prompt.pcm 48k stereo> <downlink.pcm> <seconds>
        final byte[] prompt = Files.readAllBytes(Paths.get(a[1]));
        final long end = System.currentTimeMillis() + Integer.parseInt(a[3]) * 1000L;
        final AudioRecord rec = (AudioRecord) down.invoke(am, in);
        log("record state=" + rec.getState() + " source=" + rec.getAudioSource());
        am.setParameters("incall_music_enabled=true");
        final AudioTrack trk = uplink(am, out);
        log("track state=" + trk.getState() + " buffer=" + trk.getBufferSizeInFrames());
        rec.startRecording(); trk.play();
        Thread w = new Thread(() -> {
            byte[] sil = new byte[48000 * 4 / 50]; int off = 0;
            while (System.currentTimeMillis() < end && am.getMode() == AudioManager.MODE_IN_CALL) {
                int n; if (off < prompt.length) { n = trk.write(prompt, off, Math.min(sil.length, prompt.length - off)); off += Math.max(n, 0); }
                else n = trk.write(sil, 0, sil.length);
                if (n < 0) { log("track write error " + n); return; }
            }
        });
        w.start(); Thread.sleep(300);
        AudioDeviceInfo td = trk.getRoutedDevice(), rd = rec.getRoutedDevice();
        dump(); log("track routed type=" + (td == null ? "null" : td.getType()) + " record routed type=" + (rd == null ? "null" : rd.getType()) + " (18=TELEPHONY)");
        try (OutputStream o = new BufferedOutputStream(new FileOutputStream(a[2]))) {
            byte[] b = new byte[16000]; long t0 = System.currentTimeMillis();
            while (System.currentTimeMillis() < end && am.getMode() == AudioManager.MODE_IN_CALL) {
                int n = rec.read(b, 0, b.length);
                if (n <= 0) { log("read " + n); break; }
                o.write(b, 0, n);
                log(String.format("t=%.1fs downlink rms=%.0f uplink played=%.1fs underruns=%d", (System.currentTimeMillis() - t0) / 1000.0, rms(b, n), pos(trk) / 48000.0, trk.getUnderrunCount()));
            }
        }
        w.join(1500);
        log("frames played=" + pos(trk) + " mode=" + am.getMode());
        rec.stop(); trk.stop(); rec.release(); trk.release();
        am.setParameters("incall_music_enabled=false");
    }
}
