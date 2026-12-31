package dev.callbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** phone.sh with an `adb` that only writes down what it is asked for. */
class PhoneShTest {
    @get:Rule val folder = TemporaryFolder()
    private val asked get() = File(folder.root, "asked").readText().lines()

    /** [says]: what calls.sh prints on the phone. Returns the exit code and what the user sees. */
    private fun run(verb: String, says: String, vararg env: Pair<String, String>): Pair<Int, String> {
        File(folder.root, "says").writeText(says)
        File(folder.root, "sleep").apply { writeText("#!/bin/sh\n") }.setExecutable(true)
        File(folder.root, "adb").apply {
            writeText(
                """
                #!/bin/bash
                cd "${folder.root}"
                case "$*" in
                  *"calls.sh "*) echo "$5" >>asked; [ ! -s broken ] || exit 1; cat says ;;
                  *get-state) echo device ;;
                  *"shell -T pm path "*) [ -f gone ] || echo package:/data/app/x/base.apk ;;
                  *) exit 1 ;;
                esac
                """.trimIndent()
            )
        }.setExecutable(true)
        val process = ProcessBuilder("bash", "phone.sh", verb).redirectErrorStream(true).apply {
            environment() += mapOf("PATH" to "${folder.root}:${System.getenv("PATH")}", "CB_SERIAL" to "0123abcd", "CB_PACKAGE" to "sinogello.geovoice") + env
        }.start()
        val text = process.inputStream.bufferedReader().readText().trim()
        return process.waitFor() to text
    }

    @Test fun `has the phone do the same as the app`() {
        run("stop", "stopped\n")
        run("status", "正在运行\n", "CB_PACKAGE" to "sinogello.geovoice.debug")
        assertEquals(listOf(Link.command("stop", "sinogello.geovoice"), Link.command("status", "sinogello.geovoice.debug")), asked.dropLast(1))
    }

    @Test fun `says in words what has happened`() {
        assertEquals(0 to "已停止", run("stop", "stopped\n"))
        val (code, text) = run("start", "was adb_allowed_connection_time null\ndenied grant\nstarted\n")
        assertEquals(0, code)
        assertTrue(text, "就会恢复原样" in text && "手机不让改有些设置" in text)
        run("start", "started\n").second.let { assertTrue(it, "恢复原样" !in it && "手机不让改" !in it) }
        fun fails(verb: String, says: String, word: String) = run(verb, says).let { assertTrue("$it", it.first == 1 && word in it.second) }
        fails("start", "busy\n", "正在通话")
        fails("start", "sh: setsid: not found\n", "setsid")
        fails("start", "", "没有启动")
        fails("stop", "busy\n", "没有收尾完")
    }

    @Test fun `says what is missing`() {
        fun allFail(why: String) = listOf("start", "stop", "status").forEach { assertEquals(it, 1 to why, run(it, "")) }
        File(folder.root, "broken").writeText("no such file in the APK")
        allFail("没有成功。「通信中转」太旧的话，先更新到 3.1 以上")
        File(folder.root, "gone").createNewFile()
        allFail("手机里没有装「通信中转」（sinogello.geovoice）")
    }
}
