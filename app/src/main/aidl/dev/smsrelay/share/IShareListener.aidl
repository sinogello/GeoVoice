package dev.smsrelay.share;

import android.os.Bundle;

/** What `:share` tells the main process. */
oneway interface IShareListener {
    /** A Report. */
    void changed(in Bundle report);
}
