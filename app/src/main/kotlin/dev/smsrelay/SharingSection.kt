package dev.smsrelay

import android.Manifest
import android.app.AlertDialog
import android.app.NotificationManager
import android.os.Build
import android.view.View
import android.widget.CompoundButton
import android.widget.Switch
import android.widget.TextView
import dev.smsrelay.SharingButton.OFF
import dev.smsrelay.SharingButton.ON
import dev.smsrelay.SharingButton.ROAMING
import dev.smsrelay.share.Report
import dev.smsrelay.share.ShareState
import dev.smsrelay.share.ShareTrouble

enum class SharingButton(val id: Int) {
    ON(R.id.shareOn),

    /** A switch. */
    ROAMING(R.id.shareRoaming),
    OFF(R.id.shareOff),
}

/** What the section about sharing mobile data says, and the buttons below it. */
class SharingView(val text: String, vararg val buttons: SharingButton) {
    companion object {
        /**
         * [connected]: with the server. [answers]: see [Web.answers]. [offered]: see [Sharing.Kept]. [latest] and [today]: of [Sharing].
         * [lineage]: see [advice]. [silent]: Android shows no notification of this app.
         */
        fun of(
            on: Boolean, latest: Report, today: Long = 0, connected: Boolean = true, answers: Boolean = true, offered: Boolean? = true, lineage: Boolean = false,
            silent: Boolean = false,
        ): SharingView {
            val view = of(on, latest, today, connected, answers, offered, lineage)
            return if (silent && ROAMING in view.buttons) SharingView("${view.text}\n$SILENT", *view.buttons) else view
        }

        private fun of(on: Boolean, latest: Report, today: Long, connected: Boolean, answers: Boolean, offered: Boolean?, lineage: Boolean): SharingView = when {
            !connected -> SharingView("要先在上面连接网页，才能让别的设备用这台手机的流量。")
            offered == false && answers -> SharingView(NOT_OFFERED, *if (on) arrayOf(OFF) else emptyArray())
            // A no from before counts only while the server answers: it may have been updated since.
            offered == false || !on && offered == null -> SharingView(NOT_KNOWN, *if (on) arrayOf(OFF) else emptyArray())
            !on -> SharingView("让你自己的电脑、平板等设备，不管在哪里，都能用这台手机的流量上网。现在没有打开。", ON)
            latest.state == ShareState.FAILED -> SharingView("⚠️ 别的设备现在用不了。\n${(latest.why ?: ShareTrouble.CRASHED).advice(lineage)}", ROAMING, OFF)
            latest.busy > 0 -> SharingView("✅ ${Sharing.inUse(today)}。", ROAMING, OFF)
            latest.state == ShareState.STARTING -> SharingView("有设备要用，正在启动，一般只要几秒。", ROAMING, OFF)
            else -> SharingView("✅ 已打开，现在没有设备在用。\n要加一台设备，请打开网页的「设置」，找到「共享流量」，点「添加设备」。", ROAMING, OFF)
        }

        private const val SILENT = "现在不许「通信中转」发通知，所以新加了设备时，手机不会提醒你。可以在系统设置里打开它的通知。"
        private const val NOT_OFFERED = "这个服务器没有打开「共享流量」，所以用不了。要请管服务器的人先更新服务器，再在它的配置里打开。"
        private const val NOT_KNOWN = "还不知道这个服务器有没有打开「共享流量」。上面显示「已连接」以后才知道。"
    }
}

/** What the owner can do about it. [lineage]: with LineageOS a VPN that lets others past it gets next to nothing from anybody any more. */
fun ShareTrouble.advice(lineage: Boolean = false) = when (this) {
    ShareTrouble.NO_MOBILE -> "手机没有移动网络。请打开「移动数据」，关掉飞行模式，再看看 SIM 卡有没有插好。"
    ShareTrouble.NO_SIGNAL ->
        "手机拿不到移动网络。可能是没有信号，或者另一张卡正在打电话，过一会儿会自己恢复。一直这样的话，看看手机管家里有没有不许本 App 用移动数据。"
    ShareTrouble.ROAMING -> "SIM 卡正在漫游，流量可能很贵，所以先停了。还是想用的话，打开下面的「漫游时也共享」。"
    ShareTrouble.VPN ->
        "手机上的 VPN 软件不让本 App 绕开它，所以走不了蜂窝数据。\n" +
            "FlClash：在「工具 → 网络」里打开「允许应用绕过VPN」，再把它关掉重新打开。" +
            (if (lineage) "不过这台手机用的是 LineageOS，这样一来别的 App 大多也不走 VPN 了。介意的话，用下面的办法。" else "") +
            "\n别的 VPN 软件：在它的设置里把本 App 排除在外。这样的话，转发到 Telegram 也就不经过 VPN 了。"
    ShareTrouble.BLOCKED ->
        "移动网络连着，但是上不了网。看看这张卡有没有欠费，流量有没有用完。系统的 VPN 设置里打开过「屏蔽未使用 VPN 的所有连接」的话，请关掉它。"
    ShareTrouble.NO_SERVER -> "手机连不上服务器，会自己再试。请看看手机的网络。网络没有问题，却一直这样的话，是服务器出了问题，请告诉管服务器的人。"
    ShareTrouble.CRASHED -> "管共享的程序出错了，已经停下来，短信和电话不受影响。请过两分钟再用，它会重新启动。一直这样的话，请重启手机。"
}

/** The section 共享流量 of [MainActivity]. */
class SharingSection(private val activity: MainActivity) {
    private val settings = Settings(activity)
    private val sharing = Sharing.get(activity)
    private val status = activity.findViewById<TextView>(R.id.shareStatus)
    private val roaming = activity.findViewById<Switch>(R.id.shareRoaming)
    private val lineage = activity.packageManager.hasSystemFeature("org.lineageos.android")
    private val notifications = activity.getSystemService(NotificationManager::class.java)
    private val switchedHere = CompoundButton.OnCheckedChangeListener { _, on -> Web.attempt { sharing.setRoaming(on) } }

    init {
        activity.onClick(R.id.shareOn) { askOn() }
        activity.onClick(R.id.shareOff) { Web.attempt { sharing.switchOff(); draw() } }
        roaming.setOnCheckedChangeListener(switchedHere)
    }

    /** Once a second while the screen is open. */
    fun draw() {
        val connected = settings.server != null
        val view = SharingView.of(
            settings.sharing, sharing.latest, sharing.today, connected, connected && Web.get(activity).answers, settings.shareOffered, lineage,
            silent = !notifications.areNotificationsEnabled(),
        )
        status.text = view.text
        if (roaming.isChecked != settings.shareRoaming) { // at first, or the app was open twice
            roaming.setOnCheckedChangeListener(null)
            roaming.isChecked = settings.shareRoaming
            roaming.setOnCheckedChangeListener(switchedHere)
        }
        for (one in SharingButton.entries) activity.findViewById<View>(one.id).visibility = if (one in view.buttons) View.VISIBLE else View.GONE
    }

    private fun askOn() {
        AlertDialog.Builder(activity)
            .setTitle("打开共享流量？")
            .setMessage(
                "打开以后，你的别的设备不管在哪里，都能用这台手机的流量上网。\n\n" +
                    "· 谁能用：只有登录网页以后，在那里添加的设备。每加一台，手机都会通知你。\n" +
                    "· 用掉的是手机上网用的那张 SIM 卡的流量。手机没有连 Wi-Fi 时，要多用一倍。\n" +
                    "· 网站看到的是这张卡的地址，就像是这台手机在上网。\n\n" +
                    "手机的「移动数据」要一直开着。",
            )
            .setPositiveButton("打开") { _, _ -> Web.attempt { switchOn() } }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun switchOn() {
        sharing.switchOn()
        draw()
        // Everything works without it, but the owner does not hear of new devices, and does not see the button 停止.
        if (Build.VERSION.SDK_INT >= 33 && !SimInfo.granted(activity, Manifest.permission.POST_NOTIFICATIONS)) {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), MainActivity.REQ_SHARING)
        }
    }
}
