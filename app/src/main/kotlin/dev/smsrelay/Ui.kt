package dev.smsrelay

import android.view.View
import android.view.WindowInsets

/** targetSdk 36 is always edge-to-edge: keep content clear of the status bar, nav bar and keyboard. */
fun View.padForSystemBars() = setOnApplyWindowInsetsListener { v, insets ->
    val bars = insets.getInsets(
        WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()
    )
    v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
    WindowInsets.CONSUMED
}
