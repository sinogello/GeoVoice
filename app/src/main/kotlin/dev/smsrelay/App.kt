package dev.smsrelay

import android.app.Application

/**
 * Remembers when the process has died of an exception, see [Settings.quietUntil]. After two crashes within 2 minutes, or 12 within
 * 12 hours, Android starts the app for no SMS any more until somebody opens it, and Telegram would fall silent too. All of that goes for the
 * main process only: [Sharing] sees to `:share`, and nothing in there may touch the settings, because they are not made for two processes.
 */
class App : Application() {
    override fun onCreate() {
        super.onCreate()
        if (getProcessName() != packageName) return
        val android = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            Web.attempt { Settings(this).crashedAt = System.currentTimeMillis() }
            android?.uncaughtException(thread, e)
        }
    }
}
