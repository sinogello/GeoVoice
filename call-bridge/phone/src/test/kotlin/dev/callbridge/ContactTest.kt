package dev.callbridge

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.PrintStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ContactTest {
    /** The end of the program. Not an Exception, because those are taken for the app's. */
    private class Quit(val code: Int) : Throwable()

    private val orders = Orders("https://192.0.2.1", "secret-token", "/data/app/one/base.apk")
    private var time = 1_000_000L
    private var missing = 0     // so often there is no app when it is looked for
    private var stopped = false
    private var alive = false
    private var answer: () -> Orders? = { orders }
    private val hellos = mutableListOf<Long>()
    private var restarts = 0
    private var ended = 0       // so often it was told that the app has ended
    private val log = ByteArrayOutputStream()

    private val app = object : App {
        override fun installed() = missing-- <= 0
        override fun stopped() = this@ContactTest.stopped
        override fun hello(): Orders? {
            hellos += time
            return answer().also { this@ContactTest.alive = true }
        }
        override fun alive() = this@ContactTest.alive
    }
    private val contact = Contact(app, { time }, { code, why -> Log.line(why); throw Quit(code) }, { restarts++ }, { ended++ }, patienceMs = 100)

    @Before fun catchLog() { Log.out = PrintStream(log, true) }
    @After fun releaseLog() {
        Log.out = System.out
        assertFalse(log.toString(), "secret" in log.toString() || "192.0.2.1" in log.toString())
    }

    private fun meet() = contact.meet(orders.apk).also { hellos.clear() }
    private fun run(seconds: Int) = repeat(seconds) {
        time += 1_000
        contact.look(news = false)
    }
    private fun ends(what: () -> Unit) = assertThrows(Quit::class.java) { what() }.code
    /** When it has said hello, in seconds from now on. */
    private fun hellosIn(seconds: Int): List<Long> {
        val start = time
        hellos.clear()
        run(seconds)
        return hellos.map { (it - start) / 1_000 }
    }

    @Test fun `begins with what the app tells it`() {
        assertEquals(orders, contact.meet(orders.apk))
        assertEquals("nothing to say as long as the app is there", emptyList<Long>(), hellosIn(7_200))
        assertEquals(0, restarts)
    }

    @Test fun `does not begin if it is not wanted`() {
        answer = { null }
        assertEquals(0, ends { meet() })
        hellos.clear()
        stopped = true
        assertEquals("then the phone's settings stay", 5, ends { meet() })
        assertEquals("that would start the app against the owner's will", 0, hellos.size)
        missing = 1_000
        assertEquals(0, ends { meet() })
    }

    @Test fun `does not take an update for the end of the app`() {
        missing = 5
        meet()
        missing = 5
        alive = false
        assertEquals(listOf(11L), hellosIn(60))
    }

    @Test fun `is started again later if the app does not answer`() {
        answer = { throw IOException() }
        assertEquals(1, ends { meet() })
        assertTrue(log.toString(), "IOException" in log.toString())
        answer = { Thread.sleep(5_000); orders }
        assertEquals("nor in time", 1, ends { meet() })
        answer = { orders.copy(apk = "/data/app/two/base.apk") }
        assertEquals("the app has just been updated", 1, ends { meet() })
    }

    @Test fun `looks for an app that has ended, at longer and longer intervals`() {
        meet()
        run(5)
        assertEquals(0, ended)
        alive = false
        run(1)
        assertEquals("what it was about to do does not come any more", 1, ended)
        answer = { throw IOException() }
        assertEquals(listOf(10L, 70L, 670L, 1270L), hellosIn(1_800))
        answer = { orders }
        assertEquals("until it answers", listOf(70L), hellosIn(1_800))
        assertEquals("once is enough", 1, ended)
        alive = false
        assertEquals("and then from the beginning", listOf(11L), hellosIn(1_800))
        assertEquals(2, ended)
        assertEquals(0, restarts)
    }

    @Test fun `does not go on starting an app that ends right away`() {
        meet()
        val start = time
        alive = false
        repeat(2_000) {
            run(1)
            if (hellos.isNotEmpty() && time - hellos.last() == 5_000L) alive = false        // it lives for 5 s
        }
        assertEquals(listOf(11L, 77L, 683L, 1_289L, 1_895L), hellos.map { (it - start) / 1_000 })
    }

    @Test fun `asks at once if the app has something new to say`() {
        meet()
        contact.look(news = true)
        assertEquals(1, hellos.size)
        alive = false
        answer = { throw IOException() }
        run(100)
        answer = { orders }
        contact.look(news = true)
        assertEquals("it does not wait then", time, hellos.last())
        assertEquals(emptyList<Long>(), hellosIn(1_800))
    }

    @Test fun `keeps trying if the app cannot say it`() {
        meet()
        answer = { throw IOException() }
        contact.look(news = true)
        assertEquals(listOf(10L, 70L), hellosIn(100))
    }

    @Test fun `ends when the app is gone, stopped or does not want it any more`() {
        meet()
        stopped = true
        run(100)
        assertEquals("nobody looks as long as the app runs", 0, hellos.size)
        alive = false
        assertEquals(5, ends { run(100) })
        missing = 1_000
        assertEquals(0, ends { run(100) })
        assertEquals("it has not been started for that", 0, hellos.size)
        missing = 0
        stopped = false
        answer = { null }
        assertEquals(0, ends { contact.look(news = true) })
    }

    @Test fun `asks to be started again until that has happened`() {
        meet()
        val others = listOf(orders.copy(address = "https://192.0.2.2"), orders.copy(token = "secret-too"), orders.copy(apk = "/data/app/two/base.apk"))
        for (other in others) {
            restarts = 0
            answer = { other }
            contact.look(news = true)
            run(9)
            assertEquals("$other", 10, restarts)
            alive = false
            answer = { throw IOException() }
            run(30)
            assertEquals("also while the app is away", 40, restarts)
            answer = { orders }
            contact.look(news = true)
            run(10)
            assertEquals("it is as it was after all", 40, restarts)
        }
        assertEquals("says so once each time", 3, log.toString().lines().count { "重新启动" in it })
    }

    @Test fun `never says hello twice at once, nor misses anything`() {
        meet()
        val said = AtomicInteger()
        val inside = AtomicInteger()
        val most = AtomicInteger()
        val last = CountDownLatch(1)
        var word = 0
        answer = {
            most.accumulateAndGet(inside.incrementAndGet(), ::maxOf)
            val heard = word
            Thread.sleep(20)
            inside.decrementAndGet()
            said.incrementAndGet()
            if (heard == 20) last.countDown()
            orders
        }
        contact.start()
        repeat(20) {
            word++
            contact.changed()
            Thread.sleep(5)
        }
        assertTrue("the last word has been heard", last.await(5, TimeUnit.SECONDS))
        assertEquals(1, most.get())
        assertTrue("${said.get()}", said.get() in 2..20)
    }
}
