package dev.smsrelay

import dev.smsrelay.SharingButton.OFF
import dev.smsrelay.SharingButton.ON
import dev.smsrelay.SharingButton.ROAMING
import dev.smsrelay.share.Report
import dev.smsrelay.share.ShareState
import dev.smsrelay.share.ShareState.FAILED
import dev.smsrelay.share.ShareState.IDLE
import dev.smsrelay.share.ShareState.READY
import dev.smsrelay.share.ShareState.STARTING
import dev.smsrelay.share.ShareTrouble
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SharingSectionTest {
    private fun assertShows(text: String, view: SharingView, vararg buttons: SharingButton) {
        assertTrue(view.text, text in view.text)
        assertEquals(view.text, buttons.toList(), view.buttons.toList())
    }

    private fun latest(state: ShareState, why: ShareTrouble? = null, busy: Int = 0) = Report(5, state, why, busy = busy)

    @Test fun `without a server there is nothing to switch on`() {
        for (on in listOf(true, false)) for (offered in listOf(true, false, null)) for (state in ShareState.entries) {
            assertShows("要先在上面连接网页", SharingView.of(on, latest(state), connected = false, offered = offered))
        }
    }

    @Test fun `a server that does not offer it, or has not said so yet`() {
        assertShows("这个服务器没有打开「共享流量」", SharingView.of(false, latest(IDLE), offered = false))
        assertShows("这个服务器没有打开「共享流量」", SharingView.of(true, latest(IDLE), offered = false), OFF)
        assertShows("还不知道这个服务器有没有打开「共享流量」", SharingView.of(false, latest(IDLE), offered = null))
        assertShows("✅ 已打开", SharingView.of(true, latest(IDLE), offered = null), ROAMING, OFF)
    }

    @Test fun `while the server does not answer, its no from before does not count, for it may have been updated since`() {
        assertShows("还不知道这个服务器有没有打开「共享流量」", SharingView.of(false, latest(IDLE), answers = false, offered = false))
        assertShows("还不知道这个服务器有没有打开「共享流量」", SharingView.of(true, latest(IDLE), answers = false, offered = false), OFF)
        assertShows("还不知道这个服务器有没有打开「共享流量」", SharingView.of(false, latest(IDLE), answers = false, offered = null))
        // Its yes does: what the owner has switched on and off is the same with and without the server.
        assertShows("现在没有打开", SharingView.of(false, latest(IDLE), answers = false), ON)
        for (offered in listOf(true, null)) assertShows("✅ 已打开", SharingView.of(true, latest(IDLE), answers = false, offered = offered), ROAMING, OFF)
    }

    @Test fun `on and off`() {
        assertShows("现在没有打开", SharingView.of(false, latest(IDLE)), ON)
        for (state in listOf(IDLE, READY)) assertShows("✅ 已打开，现在没有设备在用", SharingView.of(true, latest(state)), ROAMING, OFF)
        assertShows("正在启动", SharingView.of(true, latest(STARTING)), ROAMING, OFF)
    }

    @Test fun `in use, with how much today`() {
        for (state in listOf(IDLE, STARTING, READY)) {
            assertShows("✅ 正在共享流量，今天 320 MB。", SharingView.of(true, latest(state, busy = 1), 320_000_000), ROAMING, OFF)
        }
        assertShows("今天不到 1 MB。", SharingView.of(true, latest(READY, busy = 1)), ROAMING, OFF)
    }

    @Test fun `every trouble has a way out`() {
        val ways = mapOf(
            ShareTrouble.NO_MOBILE to "「移动数据」",
            ShareTrouble.NO_SIGNAL to "手机管家",
            ShareTrouble.ROAMING to "打开下面的「漫游时也共享」",
            ShareTrouble.VPN to "「允许应用绕过VPN」",
            ShareTrouble.BLOCKED to "「屏蔽未使用 VPN 的所有连接」",
            ShareTrouble.NO_SERVER to "手机的网络",
            ShareTrouble.CRASHED to "过两分钟再用",
        )
        for (trouble in ShareTrouble.entries) {
            val view = SharingView.of(true, latest(FAILED, trouble, busy = 1))
            assertShows("⚠️ 别的设备现在用不了。\n${trouble.advice()}", view, ROAMING, OFF)
            assertTrue(view.text, ways.getValue(trouble) in view.text)
        }
        assertShows(ShareTrouble.CRASHED.advice(), SharingView.of(true, latest(FAILED)), ROAMING, OFF) // without a reason it is this one
    }

    @Test fun `past the VPN Telegram goes without it too, and with LineageOS everybody does`() {
        for (lineage in listOf(false, true)) {
            val text = SharingView.of(true, latest(FAILED, ShareTrouble.VPN), lineage = lineage).text
            assertTrue(text, text.endsWith("别的 VPN 软件：在它的设置里把本 App 排除在外。这样的话，转发到 Telegram 也就不经过 VPN 了。"))
            assertEquals(text, lineage, "别的 App 大多也不走 VPN 了" in text)
        }
    }

    @Test fun `without notifications it says what the owner does not hear of`() {
        val hint = "新加了设备时，手机不会提醒你"
        for (state in ShareState.entries) for (busy in listOf(0, 1)) {
            val report = latest(state, busy = busy)
            assertShows(hint, SharingView.of(true, report, silent = true), ROAMING, OFF)
            assertTrue(hint !in SharingView.of(true, report).text)
        }
        for (view in listOf(
            SharingView.of(false, latest(IDLE), silent = true), SharingView.of(false, latest(IDLE), offered = null, silent = true),
            SharingView.of(true, latest(IDLE), offered = false, silent = true), SharingView.of(true, latest(IDLE), connected = false, silent = true),
        )) assertTrue(view.text, hint !in view.text)
    }

    @Test fun `it speaks of the switch by its name`() {
        val name = Regex("「(漫游[^」]*)」").find(ShareTrouble.ROAMING.advice())!!.groupValues[1]
        val layout = File("src/main/res/layout/activity_main.xml").readText()
        assertTrue(name, "android:text=\"$name（" in layout.substringAfter("@+id/shareRoaming"))
    }
}
