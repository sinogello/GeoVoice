package dev.smsrelay

import android.app.Activity
import android.content.SharedPreferences
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Recent forwarding attempts, newest first; updates live while it is open. */
class LogActivity : Activity() {

    private val timeFormat = DateTimeFormatter.ofPattern("MM-dd HH:mm:ss")
    private lateinit var list: ViewGroup
    private lateinit var empty: View
    private lateinit var clear: View

    // SharedPreferences keeps listeners weakly, so hold it in a field.
    private val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
        runOnUiThread { render() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_log)
        findViewById<View>(R.id.root).padForSystemBars()
        list = findViewById(R.id.entries)
        empty = findViewById(R.id.empty)
        clear = findViewById(R.id.clearLog)
        clear.setOnClickListener { ForwardLog.clear(this) }
        findViewById<View>(R.id.back).setOnClickListener { finish() }
    }

    override fun onStart() {
        super.onStart()
        ForwardLog.prefs(this).registerOnSharedPreferenceChangeListener(listener)
        render()
    }

    override fun onStop() {
        super.onStop()
        ForwardLog.prefs(this).unregisterOnSharedPreferenceChangeListener(listener)
    }

    private fun render() {
        val entries = ForwardLog.entries(this)
        empty.visibility = if (entries.isEmpty()) View.VISIBLE else View.GONE
        clear.visibility = if (entries.isEmpty()) View.GONE else View.VISIBLE
        list.removeAllViews()
        for (entry in entries) {
            val row = layoutInflater.inflate(R.layout.item_log, list, false)
            row.findViewById<TextView>(R.id.from).text = entry.from
            row.findViewById<TextView>(R.id.time).text =
                Instant.ofEpochMilli(entry.time).atZone(ZoneId.systemDefault()).format(timeFormat)
            row.findViewById<TextView>(R.id.result).text = entry.status
            list.addView(row)
        }
    }
}
