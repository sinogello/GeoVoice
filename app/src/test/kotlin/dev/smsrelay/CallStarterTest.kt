package dev.smsrelay

import dev.smsrelay.CallState.Down
import dev.smsrelay.adb.NotPaired
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.IOException

class CallStarterTest {
    /** A phone on which everything works, unless a test says otherwise. */
    private open class Phone(var wireless: Boolean = false) : CallStarter.Host {
        var wifi = true
        var maySwitch = true
        var port: Int? = 40001
        var says = "started\n"
        var comes = true
        val done = ArrayList<String>()

        override fun onWifi() = wifi
        override fun debugging() = wireless
        override fun debug(on: Boolean): Boolean {
            done += "wireless $on"
            if (maySwitch) wireless = on
            return maySwitch
        }
        override fun port(ms: Long) = port.takeIf { wireless }
        override fun answers(port: Int) = wireless
        override fun closeQuestion() { done += "question closed" }
        override fun calls(port: Int, verb: String): String {
            assertEquals(this.port, port)
            done += verb
            return if (verb != "status") says else "没有运行\n12-31 11:22:33.123 找不到 App\n12-31 11:22:34.001 连不上 App，稍后再试\n"
        }
        override fun changed(was: Map<String, String>) { if (was.isNotEmpty()) done += "was $was" }
        override fun prepared(refused: List<String>, asks: Boolean) { done += "refused $refused${if (asks) ", asks" else ""}" }
        override fun hello() = comes
    }

    private fun failing(e: IOException) = object : Phone() {
        override fun calls(port: Int, verb: String) = throw e
    }

    private fun Phone.start(again: Boolean = false, switchOff: Boolean = false) = CallStarter(this).start(again, switchOff)
    private fun Phone.asks(switchOff: Boolean = false) = CallStarter(this).asks(switchOff)

    @Test fun `wireless debugging is on only for as long as it takes`() {
        val phone = Phone()
        assertNull(phone.start())
        assertEquals(listOf("wireless true", "start", "refused []", "wireless false"), phone.done)
    }

    @Test fun `it stays on if the owner had it on, but not if that was for pairing`() {
        val phone = Phone(wireless = true)
        assertNull(phone.start())
        assertEquals(true, phone.wireless)
        assertNull(phone.start(switchOff = true))
        assertEquals(false, phone.wireless)
    }

    /** Android 17 then has it running with the switch off, and notices only when that is changed. */
    @Test fun `it does not stay on if the owner has allowed it after the app had given up`() {
        val phone = object : Phone(wireless = true) {
            var switch = false
            override fun debug(on: Boolean): Boolean {
                if (on != switch) super.debug(on)
                switch = on
                return true
            }
        }
        assertNull(phone.start(switchOff = true))
        assertEquals(false, phone.wireless)
        assertEquals("only at the end, for it makes the phone ask again", listOf("start", "refused []", "wireless true", "wireless false", "question closed"), phone.done)
    }

    @Test fun `it says when the phone is going to ask again`() {
        val phone = Phone().apply { says = "was adb_enabled 0\r\nasks\r\nstarted\r\n" }
        assertNull(phone.start())
        assertEquals(listOf("wireless true", "start", "was {adb_enabled=0}", "refused [], asks", "wireless false"), phone.done)
        assertEquals("that is no reason", Down(Trouble.FAILED, null), Phone().apply { says = "asks\n" }.start())
    }

    @Test fun `the phone asks once more, and the owner allows it for good, or not`() {
        val phone = Phone().apply { says = "trusted\r\n" }
        assertEquals(false, phone.asks())
        assertEquals(listOf("wireless true", "asks", "wireless false"), phone.done)
        phone.says = "asks\r\n"
        assertEquals(true, phone.asks())
        assertEquals(false, phone.wireless)
    }

    @Test fun `the phone asks once more, and nobody answers`() {
        val phone = Phone().apply { port = null }
        assertEquals(true, phone.asks())
        assertEquals(listOf("wireless true", "wireless false", "question closed"), phone.done)
    }

    @Test fun `if it is on it has to be off once before the phone asks, and stays on for the owner`() {
        val phone = Phone(wireless = true).apply { says = "trusted\n" }
        assertEquals(false, phone.asks())
        assertEquals(listOf("wireless false", "wireless true", "asks"), phone.done)
        assertEquals(false, phone.asks(switchOff = true))
        assertEquals(false, phone.wireless)
    }

    @Test fun `what the phone does could not be found out`() {
        for (phone in listOf(Phone().apply { wifi = false }, Phone().apply { maySwitch = false }, failing(IOException()), failing(NotPaired()))) {
            assertEquals(true, phone.asks())
            assertEquals(false, phone.wireless)
        }
    }

    @Test fun `what has been changed and refused is kept`() {
        val phone = Phone()
        phone.says = "was adb_enabled 0\r\nwas adb_allowed_connection_time null\r\ndenied grant\r\nstarted\r\n"
        assertNull(phone.start())
        assertEquals(listOf("was {adb_enabled=0, adb_allowed_connection_time=null}", "refused [grant]"), phone.done.subList(2, 4))
        phone.done.clear()
        phone.says = "was adb_enabled 0\nwas adb_allowed_connection_time 604800000\ndenied adb_allowed_connection_time\nstarted\n"
        assertNull(phone.start())
        assertEquals("what was refused is as it was", listOf("was {adb_enabled=0}", "refused [adb_allowed_connection_time]"), phone.done.subList(2, 4))
    }

    @Test fun `the phone's service starts anew with the first change, and what was said by then is kept`() {
        val phone = Phone().apply { says = "was adb_enabled 0\n" }
        assertEquals(Down(Trouble.FAILED), phone.start())
        assertEquals(listOf("wireless true", "start", "was {adb_enabled=0}", "wireless false"), phone.done)
    }

    @Test fun `another app that answers in place of the phone cannot have any setting put back`() {
        val phone = Phone()
        phone.says = "was http_proxy 10.0.0.2:8080\nwas adb_enabled 0\nstarted\n"
        assertNull(phone.start())
        assertEquals("was {adb_enabled=0}", phone.done[2])
    }

    @Test fun `it does not start without USB debugging, and says why`() {
        val phone = Phone().apply { says = "was adb_enabled 0\ndenied adb_enabled\n手机不让 App 打开「USB 调试」\n" }
        assertEquals(Down(Trouble.FAILED, "手机不让 App 打开「USB 调试」"), phone.start())
        assertEquals(listOf("wireless true", "start", "wireless false"), phone.done)
    }

    @Test fun `without Wi-Fi nothing is touched`() {
        val phone = Phone().apply { wifi = false }
        assertEquals(Down(Trouble.NO_WIFI), phone.start())
        assertEquals(emptyList<String>(), phone.done)
    }

    @Test fun `the app may not switch it`() {
        assertEquals(Down(Trouble.DEBUGGING_OFF), Phone().apply { maySwitch = false }.start())
    }

    @Test fun `the phone does not know this Wi-Fi and asks the owner`() {
        val phone = Phone().apply { port = null }
        assertEquals(Down(Trouble.NO_PORT), phone.start())
        assertEquals(false, phone.wireless)
    }

    @Test fun `it is on but not there, so that it has to be off once before the phone asks again`() {
        val phone = Phone(wireless = true).apply { port = null }
        assertEquals(Down(Trouble.NO_PORT), phone.start())
        assertEquals(false, phone.wireless)
    }

    @Test fun `the owner has switched on what the app may not`() {
        val phone = Phone(wireless = true).apply { maySwitch = false }
        assertNull(phone.start(switchOff = true))
        assertEquals(true, phone.wireless)
    }

    @Test fun `a call that is on is left alone`() {
        val phone = Phone().apply { says = "busy\n" }
        assertEquals(Down(Trouble.BUSY), phone.start())
        assertEquals(listOf("wireless true", "start", "wireless false"), phone.done)
    }

    @Test fun `the owner has switched debugging off since the last time`() {
        val phone = Phone().apply { says = "off\n" }
        assertEquals(Down(Trouble.SWITCHED_OFF), phone.start(again = true))
        assertEquals(listOf("wireless true", "again", "wireless false"), phone.done)
    }

    @Test fun `the program does not come, and its last words say why`() {
        assertEquals(Down(Trouble.FAILED, "连不上 App，稍后再试"), Phone().apply { comes = false }.start())
    }

    @Test fun `the shell cannot do it`() {
        assertEquals(Down(Trouble.FAILED, "sh: unzip: inaccessible or not found"), Phone().apply { says = "sh: unzip: inaccessible or not found\n" }.start())
        assertEquals(Down(Trouble.FAILED, null), Phone().apply { says = "" }.start())
    }

    @Test fun `the phone does not know the app, or does not answer`() {
        val stranger = failing(NotPaired())
        assertEquals(Down(Trouble.NOT_PAIRED), stranger.start())
        assertEquals(false, stranger.wireless)
        stranger.wireless = true
        assertEquals(Down(Trouble.NOT_PAIRED), stranger.start(switchOff = true))
        assertEquals("the owner is just about to pair it", true, stranger.wireless)
        assertEquals(Down(Trouble.FAILED, "手机的调试服务没有回应（IOException）"), failing(IOException()).start())
    }
}
