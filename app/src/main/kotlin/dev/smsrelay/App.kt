package dev.smsrelay

import android.app.Application

/**
 * Remembers when the process has died of an exception, see [Settings.quietUntil]. After two crashes within 2 minutes, or 12 within
 * 12 hours, Android starts the app for no SMS any more until somebody opens it, and Telegram would fall silent too.
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        val android = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            Web.attempt { Settings(this).crashedAt = System.currentTimeMillis() }
            android?.uncaughtException(thread, e)
        }
    }
}
