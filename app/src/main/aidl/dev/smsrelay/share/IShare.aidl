package dev.smsrelay.share;

import android.os.Bundle;
import dev.smsrelay.share.IShareListener;

/** What the main process asks of the process `:share`. Nobody waits for an answer, see "In the app, for sharing" in PROTOCOL.md. */
oneway interface IShare {
    /** An Order. From now on only this listener is told anything. */
    void order(in Bundle order, IShareListener listener);

    /** Close everything and give the mobile network back, at once. */
    void stop();
}
