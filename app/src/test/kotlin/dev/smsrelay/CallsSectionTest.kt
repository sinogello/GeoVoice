package dev.smsrelay

import dev.smsrelay.CallState.Asking
import dev.smsrelay.CallState.Down
import dev.smsrelay.CallState.Off
import dev.smsrelay.CallState.Running
import dev.smsrelay.CallState.Starting
import dev.smsrelay.CallsButton.CANCEL
import dev.smsrelay.CallsButton.DEVELOPER
import dev.smsrelay.CallsButton.OFF
import dev.smsrelay.CallsButton.ON
import dev.smsrelay.CallsButton.PAIR
import dev.smsrelay.CallsButton.RETRY
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallsSectionTest {
    private fun assertShows(text: String, view: CallsView, vararg buttons: CallsButton) {
        assertTrue(view.text, text in view.text)
        assertEquals(view.text, buttons.toList(), view.buttons.toList())
    }

    @Test fun `without a server there is nothing to switch on`() {
        for (state in listOf(Off, Starting, Running(null), Down(Trouble.FAILED))) {
            assertShows("要先在上面连接网页", CallsView.of(state, connected = false))
        }
    }

    @Test fun `on and off`() {
        assertShows("现在没有开启", CallsView.of(Off), ON)
        assertShows("正在启动", CallsView.of(Starting), OFF)
        assertShows("✅ 已开启", CallsView.of(Running(null)), OFF)
        assertShows("⚠️ 现在还不能打电话：连不上服务器。", CallsView.of(Running("连不上服务器")), OFF)
        assertShows("正在关闭", CallsView.of(Off, ending = true))
    }

    @Test fun `a phone that does not allow everything`() {
        assertShows("打开「无线调试」，就会启动", CallsView.of(Running(null), needsHelp = true), OFF)
        assertShows("「USB 调试（安全设置）」", CallsView.of(Running(null), needsHelp = true, maker = Maker.XIAOMI), DEVELOPER, RETRY, OFF)
        assertShows("连不上服务器", CallsView.of(Running("连不上服务器"), needsHelp = true), OFF)
        // There the program may start and then not get through to the app.
        assertShows("「禁止权限监控」", CallsView.of(Down(Trouble.FAILED), maker = Maker.OPPO), DEVELOPER, RETRY, OFF)
    }

    @Test fun `the phone is going to ask again after a restart`() {
        assertShows("没有勾上「始终允许」", CallsView.of(Running(null, asks = true)), RETRY, OFF)
        assertShows("手机马上会问", CallsView.of(Asking), OFF)
        assertShows("连不上服务器", CallsView.of(Running("连不上服务器", asks = true)), OFF)
        // There the owner has to switch it on themselves each time, and is asked then.
        assertShows("打开「无线调试」，就会启动", CallsView.of(Running(null, asks = true), needsHelp = true), OFF)
    }

    @Test fun `a Xiaomi phone with another system has the usual names`() {
        for (own in listOf("V14.0.8.0.TMCCNXM", "OS1.0.26.0.UMCCNXM", "OS3.0.4.0.WMCCNXM")) assertEquals(own, Maker.XIAOMI, Maker.of("Xiaomi", own))
        for (other in listOf("a1b2c3d4e5", "eng.root.20260101", "1700000000", "")) assertEquals(other, Maker.OTHER, Maker.of("Xiaomi", other))
        assertEquals(Maker.OPPO, Maker.of("OnePlus", "V.R4T3"))
        assertEquals(Maker.OTHER, Maker.of("Google", "14567890"))
    }

    @Test fun `every trouble has a way out`() {
        val ways = mapOf(
            Trouble.NO_WIFI to listOf(RETRY, OFF),
            Trouble.DEBUGGING_OFF to listOf(DEVELOPER, RETRY, OFF),
            Trouble.NO_PORT to listOf(DEVELOPER, RETRY, OFF),
            Trouble.SWITCHED_OFF to listOf(RETRY, OFF),
            Trouble.NOT_PAIRED to listOf(PAIR, OFF),
            Trouble.BUSY to listOf(RETRY, OFF),
            Trouble.FAILED to listOf(RETRY, OFF),
        )
        for (trouble in Trouble.entries) {
            assertShows("⚠️ 现在还不能打电话。\n${Down(trouble).advice()}", CallsView.of(Down(trouble)), *ways.getValue(trouble).toTypedArray())
        }
    }

    @Test fun `it speaks only of buttons that are there`() {
        val names = mapOf(ON to "开启", PAIR to "重新配对", DEVELOPER to "打开开发者选项", RETRY to "重试", OFF to "关闭")
        val states = Trouble.entries.map(::Down) + listOf(Off, Starting, Asking, Running(null), Running(null, asks = true))
        for (maker in Maker.entries) for (step in listOf(null, CallSetup.Step.ASKING)) for (state in states) for (needsHelp in listOf(true, false)) {
            val view = CallsView.of(state, step = step, needsHelp = needsHelp, maker = maker)
            for ((button, name) in names) if ("点「$name」" in view.text) assertTrue(view.text, button in view.buttons)
        }
    }

    @Test fun `why it has failed`() {
        assertTrue(Down(Trouble.FAILED, "连不上 App").advice().startsWith("没有启动成功：连不上 App。\n"))
        assertTrue(Down(Trouble.FAILED).advice().startsWith("没有启动成功。\n"))
    }

    @Test fun `the steps, whatever the state is`() {
        for (state in listOf(Off, Down(Trouble.NOT_PAIRED))) {
            val view = CallsView.of(state, step = CallSetup.Step.ASKING)
            assertShows("「版本号」", view, DEVELOPER, CANCEL)
            assertEquals(listOf("1.", "2.", "3.", "4."), view.text.lines().drop(1).map { it.take(2) })
            assertFalse(view.text, "小米" in view.text)
        }
        assertShows("「原生样式」", CallsView.of(Off, step = CallSetup.Step.ASKING, maker = Maker.XIAOMI), DEVELOPER, CANCEL)
        assertShows("「软件信息」", CallsView.of(Off, step = CallSetup.Step.ASKING, maker = Maker.of("samsung", "S9380ZCS5BYLR")), DEVELOPER, CANCEL)
        assertShows("正在配对", CallsView.of(Off, step = CallSetup.Step.PAIRING), CANCEL)
    }
}
