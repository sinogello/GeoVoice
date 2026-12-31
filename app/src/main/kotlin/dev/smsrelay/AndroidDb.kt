package dev.smsrelay

import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabase.OpenParams
import android.database.sqlite.SQLiteOpenHelper

class AndroidDb(context: Context) : Db {
    // Android's defaults, written down because "at most once" depends on them: with a write-ahead log the last commit can be gone
    // after a power cut, and an SMS would go out a second time.
    private val durable = OpenParams.Builder().setJournalMode("TRUNCATE").setSynchronousMode("FULL").build()

    private val helper = object : SQLiteOpenHelper(context, "web.db", 1, durable) {
        // Also in the middle of a long life: Android deletes a damaged file, and the next statement gets a new one.
        override fun onCreate(db: SQLiteDatabase) = Store.TABLES.forEach(db::execSQL)
        override fun onUpgrade(db: SQLiteDatabase, from: Int, to: Int) = Unit
    }

    override fun exec(sql: String, vararg args: Any?) = helper.writableDatabase.execSQL(sql, args)

    override fun <T> query(sql: String, vararg args: Any?, read: (Db.Row) -> T): List<T> =
        helper.writableDatabase.rawQuery(sql, args.map { it.toString() }.toTypedArray()).use { cursor ->
            val row = CursorRow(cursor)
            buildList { while (cursor.moveToNext()) add(read(row)) }
        }

    override fun <T> transaction(block: () -> T): T {
        val db = helper.writableDatabase
        db.beginTransaction()
        try {
            return block().also { db.setTransactionSuccessful() }
        } finally {
            db.endTransaction()
        }
    }

    private class CursorRow(private val cursor: Cursor) : Db.Row {
        override fun long(column: Int) = cursor.getLong(column)
        override fun text(column: Int): String? = cursor.getString(column)
    }
}
