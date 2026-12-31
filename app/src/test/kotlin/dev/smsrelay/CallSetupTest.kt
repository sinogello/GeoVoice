package dev.smsrelay

import dev.smsrelay.CallSetup.Note
import dev.smsrelay.CallSetup.Step
import dev.smsrelay.CallState.Down
import dev.smsrelay.CallState.Running
import dev.smsrelay.CallState.Starting
import dev.smsrelay.adb.WrongCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException

class CallSetupTest {
    /** A phone with its own clock. What it is told to do in the background waits until a test says what has come of it. */
    private class Phone : CallSetup.Phone {
        override var canShow = true
        override var calls: CallState = CallState.Off
        val notes = ArrayList<Note?>()
        val tried = ArrayList<Pair<Int, String>>()
        var watches = 0
        private lateinit var digits: (Int?) -> Unit
        private lateinit var paired: (Throwable?) -> Unit
        private val later = ArrayList<Pair<Long, () -> Unit>>()
        private var now = 0L

        override fun watch(changed: (Int?) -> Unit): AutoCloseable {
            digits = changed
            watches++
            return AutoCloseable { watches-- }
        }
        override fun pair(port: Int, code: String, done: (Throwable?) -> Unit) {
            tried += port to code
            paired = done
        }
        override fun switchOn() { calls = Starting }
        override fun show(note: Note?) { notes += note }
        override fun later(ms: Long, block: () -> Unit) { later += now + ms to block }

        fun shows(port: Int?) = digits(port)
        fun says(e: Throwable?) = paired(e)
        fun wait(seconds: Int) = repeat(seconds) {
            now += 1_000
            val due = later.filter { it.first <= now }
            later -= due.toSet()
            due.forEach { it.second() }
        }
        /** Since the last time. */
        fun news() = notes.toList().also { notes.clear() }
    }

    private val phone = Phone()
    private val setup = CallSetup(phone)

    private fun started() = assertTrue(setup.begin())

    /** The field is there, the owner sees it at once, and the text begins like this. */
    private fun assertAsks(port: Int, start: String, note: Note?) {
        assertEquals("输入 6 位配对码", note!!.title)
        assertTrue(note.text, note.text.startsWith(start))
        assertEquals(port, note.port)
        assertTrue(note.loud)
        assertFalse(note.over)
    }

    @Test fun `asks for the digits as soon as the phone shows some, and only then`() {
        started()
        val first = phone.news().single()!!
        assertEquals("先让手机显示配对码", first.title)
        assertNull(first.port)
        assertFalse(first.loud)
        assertFalse(first.over)
        phone.shows(40001)
        phone.shows(40001)
        assertAsks(40001, "把手机上显示的 6 位数字填在这里", phone.news().single())
        phone.shows(null)
        assertEquals(listOf(first), phone.news())
        phone.shows(40002)
        assertAsks(40002, "把手机上显示的 6 位数字填在这里", phone.news().single())
        assertEquals(Step.ASKING, setup.step)
    }

    @Test fun `with the right digits calls are switched on`() {
        started()
        phone.shows(40001)
        phone.news()
        setup.answer(40001, "123456")
        assertEquals(Step.PAIRING, setup.step)
        assertEquals(listOf("正在配对…"), phone.news().map { it?.title })
        phone.shows(null) // the phone takes the digits away before it says that it was all right
        assertEquals(emptyList<Note>(), phone.news())
        phone.says(null)
        assertEquals(listOf(40001 to "123456"), phone.tried)
        assertNull(setup.step)
        assertEquals(0, phone.watches)
        assertEquals(Starting, phone.calls)
        assertEquals(listOf("正在启动电话功能"), phone.news().map { it?.title })
        phone.wait(5)
        phone.calls = Running("正在连接服务器")
        phone.wait(5)
        assertEquals("not yet connected is no news", emptyList<Note>(), phone.news())
        phone.calls = Running(null)
        phone.wait(5)
        assertEquals(listOf(Note("✅ 可以打电话了", "在网页上就能用这台手机打电话、接电话。", loud = true, over = true)), phone.news())
        phone.calls = Down(Trouble.FAILED)
        phone.wait(1000)
        assertEquals("what happens later is no matter of the pairing", emptyList<Note>(), phone.news())
    }

    @Test fun `it works, but the phone is going to ask again after a restart`() {
        paired()
        phone.calls = Running(null, asks = true)
        phone.wait(1000)
        val note = phone.news().single()!!
        assertEquals("✅ 可以打电话了，还差一步", note.title)
        assertTrue(note.text, "没有勾上「始终允许」" in note.text && "点「重试」" in note.text)
        assertTrue(note.loud && note.over)
    }

    @Test fun `wrong digits can be typed again, as long as the phone shows them`() {
        started()
        phone.shows(40001)
        setup.answer(40001, "123456")
        phone.news()
        phone.says(WrongCode())
        assertAsks(40001, "⚠️ 配对码不对", phone.news().single())
        assertEquals(CallState.Off, phone.calls)
        setup.answer(40001, "123457")
        assertEquals(listOf("正在配对…"), phone.news().map { it?.title })
        phone.shows(null) // on some phones they may be gone after one mistake
        phone.says(WrongCode())
        val note = phone.news().single()!!
        assertTrue(note.text, note.text.startsWith("⚠️ 配对码不对"))
        assertNull(note.port)
        assertTrue(note.loud)
        phone.shows(40002)
        assertAsks(40002, "把手机上显示的 6 位数字填在这里", phone.news().single())
        assertEquals(1, phone.watches)
    }

    @Test fun `the phone does not answer`() {
        started()
        phone.shows(40001)
        setup.answer(40001, "123456")
        phone.news()
        phone.says(ConnectException())
        assertAsks(40001, "⚠️ 没有配对成功（ConnectException）", phone.news().single())
        assertEquals(Step.ASKING, setup.step)
    }

    @Test fun `what is no code is not tried, and the field stays`() {
        started()
        phone.shows(40001)
        phone.news()
        setup.answer(40001, "12345")
        assertAsks(40001, "⚠️ 配对码是 6 位数字", phone.news().single())
        setup.answer(40001, "")
        assertAsks(40001, "⚠️ 配对码是 6 位数字", phone.news().single())
        assertEquals(emptyList<Pair<Int, String>>(), phone.tried)
    }

    @Test fun `what is a code`() {
        for (typed in listOf("123456", " 123 456 ", "123-456", "１２３４５６", "１２３　４５６", "配对码 123456。")) {
            assertEquals("123456", CallSetup.code(typed))
        }
        assertEquals("000000", CallSetup.code("000000"))
        for (typed in listOf("", "12345", "1234567", "abcdef", "一二三四五六")) assertNull(typed, CallSetup.code(typed))
    }

    @Test fun `sent twice, tried once`() {
        started()
        phone.shows(40001)
        setup.answer(40001, "123456")
        setup.answer(40001, "123456")
        assertEquals(1, phone.tried.size)
    }

    @Test fun `the process is gone in the meantime, and what is typed still counts`() {
        setup.answer(40001, "123456")
        assertEquals(listOf(40001 to "123456"), phone.tried)
        phone.shows(40001)
        phone.news()
        phone.says(WrongCode())
        assertAsks(40001, "⚠️ 配对码不对", phone.news().single())
        assertEquals(1, phone.watches)
    }

    @Test fun `cancelled while the phone is thinking about the digits`() {
        started()
        phone.shows(40001)
        setup.answer(40001, "123456")
        phone.news()
        setup.end()
        phone.says(null)
        phone.shows(40002)
        phone.wait(1000)
        assertEquals(listOf<Note?>(null), phone.news())
        assertEquals(CallState.Off, phone.calls)
        assertNull(setup.step)
        assertEquals(0, phone.watches)
    }

    @Test fun `ends by itself ten minutes after the last thing that has happened`() {
        started()
        phone.wait(599)
        phone.shows(40001)
        phone.wait(599)
        setup.answer(40001, "123456")
        phone.wait(1000) // it is up to the phone now
        assertEquals(Step.PAIRING, setup.step)
        phone.says(WrongCode())
        phone.wait(599)
        assertEquals(Step.ASKING, setup.step)
        phone.news()
        phone.wait(1)
        assertNull(setup.step)
        assertEquals(listOf<Note?>(null), phone.news())
        assertEquals(0, phone.watches)
    }

    @Test fun `begun twice there is one, and it can begin again after the end`() {
        started()
        phone.news()
        started()
        assertEquals(emptyList<Note>(), phone.news())
        assertEquals(1, phone.watches)
        setup.end()
        phone.wait(300)
        started()
        phone.wait(400) // the ten minutes of the first time are over
        assertEquals(Step.ASKING, setup.step)
    }

    @Test fun `without notifications it does not begin`() {
        phone.canShow = false
        assertFalse(setup.begin())
        assertNull(setup.step)
        assertEquals(emptyList<Note>(), phone.notes)
        assertEquals(0, phone.watches)
    }

    /** Up to the point where calls are being started. */
    private fun paired() {
        setup.answer(40001, "123456")
        phone.says(null)
        phone.news()
    }

    @Test fun `says what keeps calls from starting, and when they work after all`() {
        paired()
        phone.calls = Down(Trouble.NO_PORT)
        phone.wait(3)
        val note = phone.news().single()!!
        assertEquals("⚠️ 现在还不能打电话", note.title)
        assertTrue(note.text, note.text.startsWith(Down(Trouble.NO_PORT).advice()))
        assertTrue(note.loud && note.over)
        phone.calls = Starting // the owner has allowed it
        phone.wait(3)
        phone.calls = Running(null)
        phone.wait(3)
        assertEquals(listOf("正在启动电话功能", "✅ 可以打电话了"), phone.news().map { it?.title })
    }

    @Test fun `after a minute it says how far it is, and no more`() {
        paired()
        phone.wait(59)
        assertEquals(emptyList<Note>(), phone.news())
        phone.wait(1)
        val note = phone.news().single()!!
        assertEquals("还在启动电话功能", note.title)
        assertTrue(note.over)
        phone.calls = Running(null)
        phone.wait(1000)
        assertEquals(emptyList<Note>(), phone.news())
    }

    @Test fun `after a minute it runs, but the server is not there`() {
        paired()
        phone.calls = Running("连不上服务器")
        phone.wait(59)
        assertEquals(emptyList<Note>(), phone.news())
        phone.wait(1000)
        assertEquals(listOf(Note("⚠️ 现在还不能打电话", "连不上服务器。\n\n点这条通知，打开本 App。", loud = true, over = true)), phone.news())
    }

    @Test fun `switched off again while it starts`() {
        paired()
        phone.calls = CallState.Off
        phone.wait(1000)
        assertEquals(listOf<Note?>(null), phone.news())
    }

    @Test fun `paired again while it starts`() {
        paired()
        phone.calls = Down(Trouble.NOT_PAIRED)
        started()
        phone.news()
        phone.wait(60)
        assertEquals("the field must not be replaced", emptyList<Note>(), phone.news())
    }
}
