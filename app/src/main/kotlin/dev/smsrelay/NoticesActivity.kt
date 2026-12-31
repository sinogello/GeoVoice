package dev.smsrelay

import android.app.Activity
import android.os.Bundle
import android.view.View
import android.widget.ArrayAdapter
import android.widget.ListView
import android.widget.TextView

/** Which version this is, where its source is, and the licences: its own, and those of what it has from other people. See `notices` in build.gradle.kts. */
class NoticesActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_notices)
        findViewById<View>(R.id.root).padForSystemBars()
        findViewById<TextView>(R.id.title).text = getString(R.string.notices, BuildConfig.VERSION_NAME)
        findViewById<View>(R.id.back).setOnClickListener { finish() }
        findViewById<ListView>(R.id.texts).apply {
            addHeaderView(layoutInflater.inflate(R.layout.header_notices, this, false), null, false)
            adapter = ArrayAdapter(this@NoticesActivity, R.layout.item_notice, listOf("LICENSE", "THIRD-PARTY.txt").flatMap(::paragraphs))
        }
    }

    // One by one, because the whole takes a while to lay out. The lines end where a wide screen does, so most of them go on here.
    private fun paragraphs(name: String) = assets.open(name).bufferedReader().use { it.readText() }
        .split(Regex("\n\\s*\n")).filter { it.isNotBlank() }.map { it.trimEnd().replace(Regex("(?<=.{50})\n[ *#/]*(?=\\w)"), " ") }
}
