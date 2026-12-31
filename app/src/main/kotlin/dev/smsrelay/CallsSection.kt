package dev.smsrelay

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.os.Build
import android.view.View
import android.widget.Button
import android.widget.TextView
import dev.smsrelay.CallsButton.CANCEL
import dev.smsrelay.CallsButton.DEVELOPER
import dev.smsrelay.CallsButton.OFF
import dev.smsrelay.CallsButton.ON
import dev.smsrelay.CallsButton.PAIR
import dev.smsrelay.CallsButton.RETRY
import android.provider.Settings as SystemSettings

enum class CallsButton(val id: Int) {
    ON(R.id.callsOn),
    PAIR(R.id.callsPair),
    DEVELOPER(R.id.callsDeveloper),
    RETRY(R.id.callsRetry),
    CANCEL(R.id.callsCancel),
    OFF(R.id.callsOff),
}

/** Phones on which some of this has other names. [more]: what else it takes in 开发者选项 before the shell may do all that it may on others. */
enum class Maker(val more: String? = null) {
    XIAOMI("打开「USB 调试（安全设置）」"),
    OPPO("关闭「权限监控」（有的手机是打开「禁止权限监控」）"),
    MEIZU("关闭「Flyme 支付保护」"),
    SAMSUNG,
    OTHER;

    companion object {
        /** [version]: of the system. If a Xiaomi phone has another one than its own, everything on it has the usual names. */
        fun of(manufacturer: String, version: String) = when (manufacturer.lowercase()) {
            "xiaomi" -> if (Regex("(V|OS)[0-9].*").matches(version)) XIAOMI else OTHER
            "oppo", "oneplus", "realme" -> OPPO
            "meizu" -> MEIZU
            "samsung" -> SAMSUNG
            else -> OTHER
        }

        val THIS by lazy { of(Build.MANUFACTURER.orEmpty(), Build.VERSION.INCREMENTAL.orEmpty()) }
    }
}

/** What the section about calls says, and the buttons below it. */
class CallsView(val text: String, vararg val buttons: CallsButton) {
    companion object {
        /** [connected]: with the server. [ending]: calls are being switched off. [step]: of [CallSetup]. [needsHelp]: `callsNeedHelp`. */
        fun of(
            state: CallState, connected: Boolean = true, ending: Boolean = false, step: CallSetup.Step? = null,
            needsHelp: Boolean = false, maker: Maker = Maker.OTHER,
        ): CallsView = when {
            !connected -> CallsView("要先在上面连接网页，才能在网页上用这台手机打电话。")
            ending -> CallsView("正在关闭…")
            step == CallSetup.Step.PAIRING -> CallsView("正在配对…", CANCEL)
            step == CallSetup.Step.ASKING -> CallsView(steps(maker), DEVELOPER, CANCEL)
            else -> when (state) {
                CallState.Off -> CallsView(
                    "用这台手机的 SIM 卡，在网页上打电话、接电话。现在没有开启。\n第一次开启要在手机上设置一下，照提示做，几分钟就好，不用接电脑。", ON,
                )
                CallState.Starting -> CallsView("正在启动，一般不到一分钟。手机问是否允许无线调试的话，$ALLOW。", OFF)
                CallState.Asking -> CallsView("手机马上会问是否允许无线调试，$ALLOW。这时也可以打电话。", OFF)
                is CallState.Running -> when {
                    state.problem != null -> CallsView("⚠️ 现在还不能打电话：${state.problem}。", OFF)
                    !needsHelp && state.asks -> CallsView("$WORKS\n$ASKS", RETRY, OFF)
                    !needsHelp -> CallsView(WORKS, OFF)
                    maker.more != null ->
                        CallsView("$WORKS\n$NOT_ALONE。在「开发者选项」里${maker.more}，再打开「无线调试」，回到这里点「重试」，以后就会自己启动。", DEVELOPER, RETRY, OFF)
                    else -> CallsView("$WORKS\n$NOT_ALONE。到时在「开发者选项」里打开「无线调试」，就会启动。", OFF)
                }
                is CallState.Down -> CallsView("⚠️ 现在还不能打电话。\n${state.advice(maker)}", *help(state.trouble, maker), OFF)
            }
        }

        private fun help(trouble: Trouble, maker: Maker) = when (trouble) {
            Trouble.NO_WIFI, Trouble.SWITCHED_OFF, Trouble.BUSY -> arrayOf(RETRY)
            Trouble.FAILED -> if (maker.more != null) arrayOf(DEVELOPER, RETRY) else arrayOf(RETRY)
            Trouble.DEBUGGING_OFF, Trouble.NO_PORT -> arrayOf(DEVELOPER, RETRY)
            Trouble.NOT_PAIRED -> arrayOf(PAIR)
        }

        private const val WORKS = "✅ 已开启，在网页上可以用这台手机打电话、接电话。"
        private const val NOT_ALONE = "⚠️ 手机不让本 App 改有些设置，所以手机重启后，电话功能不会自己启动"
        private const val ASKS = "⚠️ 还差一步：上次手机问是否允许无线调试时，没有勾上「始终允许」。这样手机重启后还会再问，没有人点「允许」，电话功能就不会启动。" +
            "连着 Wi-Fi 时点「重试」，手机会马上再问一次，$ALLOW。"

        private fun steps(maker: Maker) = "配对只要做一次，照下面做：\n" +
            "1. 手机先连上 Wi-Fi。还没有「开发者选项」的话，先${unlock(maker)}。\n" +
            "2. 点下面的「打开开发者选项」，找到「无线调试」，点这几个字进去，把开关打开。手机问是否允许的话，$ALLOW。\n" +
            "3. 点${CallSetup.WITH_CODE}，手机会显示 6 位数字。\n" +
            "4. 不要离开那个页面。从屏幕左上角往下划，打开通知栏，在本 App 的通知里填这 6 位数字。" +
            if (maker == Maker.XIAOMI) "\n小米手机的通知里没有地方填的话：在系统设置里搜「通知样式」，改成「原生样式」，再从第 3 步做起。" else ""

        /** The way to 开发者选项 on a phone that does not show it yet. */
        fun unlock(maker: Maker) = when (maker) {
            Maker.XIAOMI -> "打开「设置」→「我的设备」→「全部参数」，连点 7 次「OS 版本」（有的手机是「MIUI 版本」）"
            Maker.SAMSUNG -> "打开「设置」→「关于手机」→「软件信息」，连点 7 次「版本号」（或「编译编号」）"
            else -> "打开「设置」→「关于手机」（或「关于本机」），连点 7 次「版本号」（或「Build 号」）"
        }
    }
}

private const val ALLOW = "勾上「始终允许」，再点「允许」"

/** What the owner can do about it. The notification of [CallSetup] says it too, and leads to the buttons that it speaks of. */
fun CallState.Down.advice(maker: Maker = Maker.THIS) = when (trouble) {
    Trouble.NO_WIFI -> "手机没有连上 Wi-Fi。手机重启后，要连一次 Wi-Fi，电话功能才能启动。连上以后会自动启动，之后用移动数据也可以。"
    Trouble.DEBUGGING_OFF ->
        "「无线调试」要手动打开：点「打开开发者选项」，打开「无线调试」，以后也不要关掉它。手机问是否允许的话，$ALLOW。然后回到这里点「重试」。"
    Trouble.NO_PORT -> "手机可能在问是否允许无线调试：$ALLOW。没有看到的话，点「重试」，手机会再问一次。还是不行，就点「打开开发者选项」，把「无线调试」关掉再打开。"
    Trouble.SWITCHED_OFF -> "「USB 调试」被关掉了，电话功能要靠它运行。还想用的话，点「重试」，本 App 会重新打开它。不想用了，就点「关闭」。"
    Trouble.NOT_PAIRED -> "手机不认识本 App，要配对一次才能启动。点「重新配对」，照提示做。"
    Trouble.BUSY -> "手机正在通话，现在不能启动。等电话结束，再点「重试」。"
    Trouble.FAILED -> "没有启动成功${detail?.let { "：$it" } ?: ""}。\n先点「重试」。还是不行的话，" +
        (maker.more?.let { "在「开发者选项」里$it，再试一次。也可以" } ?: "") + "重启手机，连上 Wi-Fi，过几分钟再看。"
}

/** The section 打电话 of [MainActivity]. */
class CallsSection(private val activity: MainActivity) {
    private val settings = Settings(activity)
    private val calls = Calls.get(activity)
    private val setup = CallSetup.get(activity)
    private val status = activity.findViewById<TextView>(R.id.callsStatus)
    private var pairIfUnknown = false // the owner has just switched calls on, and perhaps the phone does not know the app any more

    init {
        for (one in CallsButton.entries) activity.onClick(one.id) { button -> Web.attempt { tapped(one, button) } }
    }

    private fun tapped(one: CallsButton, button: Button) = when (one) {
        ON -> askOn()
        PAIR -> pair()
        DEVELOPER -> openDeveloperOptions()
        RETRY -> {
            calls.retry()
            draw()
        }
        CANCEL -> {
            setup.end()
            draw()
        }
        OFF -> askOff(button)
    }

    /** Once a second while the screen is open. */
    fun draw() {
        val state = calls.state
        val connected = settings.server != null
        if (!connected && setup.step != null) setup.end()
        if (state is CallState.Running) pairIfUnknown = false
        if (pairIfUnknown && state is CallState.Down && state.trouble == Trouble.NOT_PAIRED) {
            pairIfUnknown = false
            return pair()
        }
        val view = CallsView.of(state, connected, ending, setup.step, settings.callsNeedHelp, Maker.THIS)
        status.text = view.text
        for (one in CallsButton.entries) activity.findViewById<View>(one.id).visibility = if (one in view.buttons) View.VISIBLE else View.GONE
    }

    private fun askOn() {
        AlertDialog.Builder(activity)
            .setTitle("开启打电话")
            .setMessage(
                "Android 不让普通 App 接触通话的声音，只有通过调试功能启动的程序可以。所以打电话的这部分，要用手机自己的「无线调试」来启动。" +
                    "第一次要配对一下，不用接电脑。\n\n" +
                    "开启后，手机会有这些变化：\n" +
                    "· 「USB 调试」一直开着。有的银行 App 会因此不能用。\n" +
                    "· 「停用 adb 授权超时功能」会打开，不然过 7 天就要重新配对。\n" +
                    "· 手机重启后，本 App 会打开「无线调试」，用一会儿就关掉。\n" +
                    "· 手机不会深度睡眠，更费电。\n\n" +
                    "以后点「关闭」，这些都会恢复原样。\n\n" +
                    "通话的声音不是在每种手机上都能接通，开启后先试打一通。",
            )
            .setPositiveButton("继续") { _, _ -> Web.attempt { switchOn() } }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun switchOn() {
        if (settings.adbKey == null) return pair()
        pairIfUnknown = true
        calls.switchOn()
        draw()
    }

    /** [mayAsk]: whether the app may show notifications. The owner has not just said no to that. */
    fun pair(mayAsk: Boolean = true) {
        if (setup.begin()) return draw()
        if (mayAsk && Build.VERSION.SDK_INT >= 33 && !SimInfo.granted(activity, Manifest.permission.POST_NOTIFICATIONS)) {
            return activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), MainActivity.REQ_NOTIFICATIONS)
        }
        val settingsPage = Intent(SystemSettings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(SystemSettings.EXTRA_APP_PACKAGE, activity.packageName)
        AlertDialog.Builder(activity)
            .setTitle("要先允许通知")
            .setMessage("配对时手机显示的 6 位数字，只能填在本 App 的通知里。\n\n请在通知设置里允许本 App 的通知，再回到这里点一次。")
            .setPositiveButton("打开通知设置") { _, _ -> activity.open(settingsPage) }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun openDeveloperOptions() {
        val options = Intent(SystemSettings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS)
            .putExtra(":settings:fragment_args_key", "toggle_adb_wireless") // the line on that page
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK) // else a page that is open already stays where it is
        activity.open(options) {
            AlertDialog.Builder(activity)
                .setTitle("打不开「开发者选项」")
                .setMessage("可能还没有启用它。先${CallsView.unlock(Maker.THIS)}，再回到这里点一次。")
                .setPositiveButton("打开设置") { _, _ -> activity.open(Intent(SystemSettings.ACTION_SETTINGS)) }
                .setNegativeButton("取消", null)
                .show()
        }
    }

    private fun askOff(button: Button) {
        if (inCall()) return
        AlertDialog.Builder(activity)
            .setTitle("关闭打电话？")
            .setMessage("网页上不能再用这台手机打电话、接电话。短信不受影响。\n\n开启时改过的手机设置会恢复原样。以后再开启，可能要重新配对。")
            .setPositiveButton("关闭") { _, _ -> Web.attempt { switchOff(button) } }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun switchOff(button: Button) {
        if (inCall()) return
        ending = true
        draw()
        activity.runInBackground(button, { try { calls.switchOff() } finally { ending = false } }) { draw() }
    }

    /** Then nothing may be switched off that would hang up. Says so. */
    fun inCall(): Boolean {
        if (!calls.busy) return false
        activity.showDialog("正在通话", "手机正在通话，或者有电话打进来。等电话结束以后再试。")
        return true
    }

    private companion object {
        /** Not of one screen: it goes on when the phone is turned. */
        @Volatile var ending = false
    }
}
