package dev.smsrelay

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.IOException

/** Sends one formatted SMS to Telegram; WorkManager retries it with backoff when the network fails. */
class ForwardWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

    override fun doWork(): Result {
        val logId = id.toString()
        val text = inputData.getString(KEY_TEXT) ?: return Result.failure()
        val settings = Settings(applicationContext)
        if (!settings.isConfigured) {
            ForwardLog.update(applicationContext, logId, "失败：还没配置 Bot Token 或 Chat ID")
            return Result.failure()
        }
        return try {
            settings.telegram().sendMessage(settings.chatId, text)
            ForwardLog.update(applicationContext, logId, "已发送")
            if (settings.markRead) markRead(logId)
            Result.success()
        } catch (e: TelegramException) {
            retryOrFail(logId, e.friendlyMessage(), e.retryable)
        } catch (e: IOException) {
            retryOrFail(logId, Errors.describe(e), true)
        } catch (e: IllegalArgumentException) {
            retryOrFail(logId, e.message ?: "配置有误", false)
        }
    }

    /** Best effort: the SMS is already delivered, so nothing here may fail or repeat the work. */
    private fun markRead(logId: String) {
        val snippet = inputData.getString(KEY_SNIPPET) ?: return
        val problem = try {
            MarkRead.mark(applicationContext, snippet, inputData.getLong(KEY_RECEIVED_AT, 0))
        } catch (e: Exception) {
            e.message ?: e.javaClass.simpleName
        }
        val outcome = if (problem == null) "已标记为已读" else "未标记已读：$problem"
        ForwardLog.update(applicationContext, logId, "已发送 · $outcome")
    }

    private fun retryOrFail(logId: String, reason: String, retryable: Boolean): Result {
        val attempt = runAttemptCount + 1
        return if (retryable && attempt < MAX_ATTEMPTS) {
            ForwardLog.update(applicationContext, logId, "第 $attempt 次发送失败，稍后重试：$reason")
            Result.retry()
        } else {
            ForwardLog.update(applicationContext, logId, "失败：$reason")
            Result.failure()
        }
    }

    companion object {
        const val KEY_TEXT = "text"
        const val KEY_FROM = "from"
        const val KEY_SNIPPET = "snippet"
        const val KEY_RECEIVED_AT = "received_at"
        const val TAG = "forward-sms"
        // Exponential backoff from 10 s, capped by WorkManager at 5 h: 20 attempts span about 2 days.
        private const val MAX_ATTEMPTS = 20
    }
}
