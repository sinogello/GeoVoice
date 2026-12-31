package dev.smsrelay

import android.content.ContentProvider
import android.content.ContentValues
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.Process
import dev.callbridge.IProgram
import dev.callbridge.Link

/** The door by which the call program comes in, see [Link]. There is no content. */
class CallsProvider : ContentProvider() {
    override fun onCreate() = true

    /** Null, unlike an empty Bundle, says that something has gone wrong, and that it should try again later. */
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        // It gets the token of this phone. Whoever is the shell may do anything in here anyway, no other app is.
        if (Binder.getCallingUid() != Process.SHELL_UID && Binder.getCallingUid() != Process.ROOT_UID) throw SecurityException()
        val program = extras?.getBinder(Link.PROGRAM)?.takeIf { method == Link.HELLO } ?: return null
        val caller = Binder.clearCallingIdentity()
        try {
            return Web.attempt { Calls.get(requireNotNull(context)).hello(IProgram.Stub.asInterface(program)) }
        } finally {
            Binder.restoreCallingIdentity(caller)
        }
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, order: String?) = null
    override fun getType(uri: Uri) = null
    override fun insert(uri: Uri, values: ContentValues?) = null
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
}
