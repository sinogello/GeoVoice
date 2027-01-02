package dev.smsrelay

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.provider.Telephony
import android.telephony.SubscriptionManager
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.CompoundButton
import android.widget.EditText
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import java.util.concurrent.Executors
import android.provider.Settings as SystemSettings

class MainActivity : Activity() {

    private lateinit var settings: Settings
    private val executor = Executors.newSingleThreadExecutor()

    private lateinit var status: TextView
    private lateinit var webStatus: TextView
    private lateinit var serverAddress: TextView
    private lateinit var address: EditText
    private lateinit var code: EditText
    private lateinit var token: EditText
    private lateinit var chatId: EditText
    private lateinit var enabled: Switch
    private lateinit var markRead: Switch
    private var calls: CallsSection? = null
    private var sharing: SharingSection? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)

        findViewById<View>(R.id.root).padForSystemBars()

        status = findViewById(R.id.status)
        webStatus = findViewById(R.id.webStatus)
        serverAddress = findViewById(R.id.serverAddress)
        address = findViewById(R.id.address)
        code = findViewById(R.id.code)
        token = findViewById(R.id.token)
        chatId = findViewById(R.id.chatId)
        enabled = findViewById(R.id.enabled)
        markRead = findViewById(R.id.markRead)

        address.setText(settings.pairing?.address)
        token.setText(settings.token)
        chatId.setText(settings.chatId)
        enabled.isChecked = settings.enabled
        markRead.isChecked = settings.markRead

        findViewById<CheckBox>(R.id.showToken).setOnCheckedChangeListener { _, show ->
            token.inputType = InputType.TYPE_CLASS_TEXT or
                if (show) InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD else InputType.TYPE_TEXT_VARIATION_PASSWORD
            token.setSelection(token.text.length)
        }
        enabled.setOnCheckedChangeListener(switchedHere)
        markRead.setOnCheckedChangeListener { _, on -> setMarkRead(on) }

        val miAutostart = findViewById<Button>(R.id.miAutostart)
        if (Maker.THIS == Maker.XIAOMI) miAutostart.visibility = View.VISIBLE

        calls = Web.attempt { CallsSection(this) }
        sharing = Web.attempt { SharingSection(this) }
        onClick(R.id.connect) { connect() }
        onClick(R.id.changeAddress) { askAddress(it, settings.pairing?.address) }
        onClick(R.id.disconnect) { askDisconnect(it) }
        onClick(R.id.verifyToken) { verifyToken(it) }
        onClick(R.id.fetchChatId) { fetchChatId(it) }
        onClick(R.id.save) { save(); toast("已保存") }
        onClick(R.id.test) { sendTest(it) }
        onClick(R.id.grantPerms) { requestPerms() }
        onClick(R.id.battery) { openBatterySettings() }
        onClick(R.id.miAutostart) {
            open(
                Intent().setComponent(
                    ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")
                )
            )
        }
        onClick(R.id.appSettings) { openAppDetails() }
        onClick(R.id.openLog) { startActivity(Intent(this, LogActivity::class.java)) }
        findViewById<Button>(R.id.openNotices).text = getString(R.string.notices, BuildConfig.VERSION_NAME)
        onClick(R.id.openNotices) { startActivity(Intent(this, NoticesActivity::class.java)) }
    }

    override fun onResume() {
        super.onResume()
        // Starts the service if it does not run, and tells the server at once what may have been put right in the system settings.
        Web.ifPaired(this) { wake() }
        refresh.run()
    }

    override fun onPause() {
        super.onPause()
        webStatus.removeCallbacks(refresh)
        save() // don't lose edits when switching to Telegram to message the bot
    }

    override fun onDestroy() {
        super.onDestroy()
        executor.shutdown()
    }

    // ---- The owner's own server ----

    /** What is typed, or null after saying what is wrong with it. */
    private fun typedAddressAndCode(): Pair<String, String>? {
        val server = runCatching { ServerApi.address(address.text.toString(), localHttp = BuildConfig.DEBUG) }.getOrElse {
            showDialog("请检查服务器地址", it.message!!)
            return null
        }
        val digits = code.text.filter { it in '0'..'9' }.toString()
        if (digits.length == 8) return server to digits
        toast("请填写网页上显示的 8 位配对码")
        return null
    }

    private fun connect() {
        if (typedAddressAndCode() == null) return
        val missing = missingPermissions(sending = true)
        if (missing.isEmpty()) pair() else requestPermissions(missing, REQ_CONNECT)
    }

    /** Also without the permissions: then the status here and the web page say what is missing. */
    private fun pair() {
        val (server, digits) = typedAddressAndCode() ?: return
        runInBackground(findViewById(R.id.connect), { Web.get(this).pair(server, digits) }) { result ->
            result.onSuccess {
                code.text.clear()
                refreshStatus()
            }.onFailure { showDialog("没有连上", ServerStatus.pairingFailed(it)) }
        }
    }

    /** [typed] is what stands in the field at first. */
    private fun askAddress(button: Button, typed: String?) {
        lateinit var field: EditText
        field = AlertDialog.Builder(this)
            .setTitle("更改服务器地址")
            .setView(R.layout.dialog_address)
            .setPositiveButton("保存") { _, _ -> changeAddress(button, field.text.toString()) }
            .setNegativeButton("取消", null)
            .show()
            .findViewById(R.id.newAddress)
        field.setText(typed)
    }

    private fun changeAddress(button: Button, typed: String) {
        fun notChanged(why: String) = AlertDialog.Builder(this)
            .setTitle("地址没有改")
            .setMessage(why)
            .setPositiveButton("返回修改") { _, _ -> askAddress(button, typed) }
            .setNegativeButton("取消", null)
            .show()
        val server = runCatching { ServerApi.address(typed, localHttp = BuildConfig.DEBUG) }.getOrElse {
            notChanged(it.message!!)
            return
        }
        runInBackground(button, { Web.get(this).move(server) }) { result ->
            result.onSuccess {
                address.setText(server)
                toast("已保存")
            }.onFailure { notChanged(ServerStatus.movingFailed(it)) }
        }
    }

    private fun askDisconnect(button: Button) {
        if (Web.attempt { calls?.inCall() } == true) return
        val waiting = Web.attempt { Web.get(this).status().counts.waiting } ?: 0
        AlertDialog.Builder(this)
            .setTitle("断开与网页的连接？")
            .setMessage(
                "以后收到的短信不再传到网页，网页上也不能用这台手机发短信。\n\n" +
                    (if (settings.calls) "打电话也会关闭，以后要重新开启。\n\n" else "") +
                    (if (settings.sharing) "共享流量也会关闭，以后要重新打开。\n\n" else "") +
                    (if (waiting > 0) "还有 $waiting 条短信没有传到网页，断开后不会再传。\n\n" else "") +
                    "网页上已有的短信不受影响，" +
                    (if (settings.telegramOn == true) "Telegram 转发也不受影响。" else "但 Telegram 转发没有打开，以后收到的短信哪里都不会去。")
            )
            .setPositiveButton("断开") { _, _ ->
                if (Web.attempt { calls?.inCall() } == true) return@setPositiveButton // one that has begun since
                runInBackground(button, { Web.get(this).unpair() }) { result ->
                    result.onFailure { showDialog("没有断开", "请再试一次。（${it.javaClass.simpleName}）") }
                    refreshStatus()
                }
            }
            .setNegativeButton("取消", null)
            .show()
    }

    /** Runs once a second while the screen is open. */
    private val refresh = object : Runnable {
        override fun run() {
            val now = Web.attempt { if (settings.pairing == null) ServerStatus() else Web.get(this@MainActivity).status() }
            webStatus.text = now?.text() ?: "⚠️ 程序出错，看不到状态"
            // Pairing again after the server has forgotten this phone keeps what is not uploaded yet, 断开 does not.
            val known = now?.paired == true && !now.rejected
            findViewById<View>(R.id.webForm).visibility = if (known) View.GONE else View.VISIBLE
            findViewById<View>(R.id.webServer).visibility = if (known) View.VISIBLE else View.GONE
            serverAddress.text = settings.pairing?.address
            // Also after it has been refused: that can be the old address of a server that has moved.
            findViewById<View>(R.id.changeAddress).visibility = if (now?.paired == true) View.VISIBLE else View.GONE
            findViewById<View>(R.id.disconnect).visibility = if (now?.paired == false) View.GONE else View.VISIBLE
            if (Web.attempt { calls!!.draw() } == null) findViewById<TextView>(R.id.callsStatus).text = "⚠️ 程序出错，看不到状态"
            if (Web.attempt { sharing!!.draw() } == null) findViewById<TextView>(R.id.shareStatus).text = "⚠️ 程序出错，看不到状态"
            showSwitch()
            refreshStatus()
            webStatus.removeCallbacks(this)
            webStatus.postDelayed(this, 1000)
        }
    }

    // ---- Telegram ----

    private val switchedHere = CompoundButton.OnCheckedChangeListener { _, on ->
        settings.enabled = on
        refreshStatus()
        Web.ifPaired(this) { wake() }
    }

    /** The page moves the switch too. */
    private fun showSwitch() {
        if (enabled.isChecked == settings.enabled) return
        enabled.setOnCheckedChangeListener(null) // the owner has not tapped it
        enabled.isChecked = settings.enabled
        enabled.setOnCheckedChangeListener(switchedHere)
    }

    /** Builds a client from what is typed in the form right now (saved or not). */
    private fun formApi() = TelegramApi(token.text.toString().trim())

    private fun verifyToken(button: Button) {
        if (token.text.isBlank()) return toast("请先填写 Bot Token")
        val api = formApi()
        runInBackground(button, { api.getMe() }) { result ->
            result.onSuccess { username ->
                showDialog(
                    "Token 有效",
                    "Bot：@$username\n\n下一步：在 Telegram 里打开 @$username，点「开始」或随便发一条消息，然后回来点「自动获取 Chat ID」。",
                )
            }.onFailure { showDialog("验证失败", Errors.describe(it)) }
        }
    }

    private fun fetchChatId(button: Button) {
        if (token.text.isBlank()) return toast("请先填写 Bot Token")
        val api = formApi()
        runInBackground(button, { api.recentChats() }) { result ->
            result.onSuccess { chats ->
                when (chats.size) {
                    0 -> showDialog("没有找到消息", "请先在 Telegram 里给你的 bot 发一条消息（比如 /start），再点一次。")
                    1 -> askChat(chats[0])
                    else -> AlertDialog.Builder(this)
                        .setTitle("哪一个是你自己的聊天？")
                        .setItems(chats.map { it.label() }.toTypedArray()) { _, which -> askChat(chats[which]) }
                        .setNegativeButton("取消", null)
                        .show()
                }
            }.onFailure { showDialog("获取失败", Errors.describe(it)) }
        }
    }

    /** Anybody can write to a bot, so the chat that is found may be a stranger's. */
    private fun askChat(chat: TelegramApi.Chat) {
        AlertDialog.Builder(this)
            .setTitle("把短信转发到这个聊天？")
            .setMessage(
                "${chat.label()}\n\n以后收到的短信，包括验证码，都会发到这里${if (chat.type == "private") "" else "，里面的人都看得到"}。\n\n" +
                    "谁都可以给 bot 发消息，所以找到的也可能是别人。不认识的话点「取消」，先在 Telegram 里给你的 bot 发一条消息，再点一次「自动获取 Chat ID」。",
            )
            .setPositiveButton("使用") { _, _ ->
                chatId.setText(chat.id.toString())
                save()
                toast("已填入并保存")
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun sendTest(button: Button) {
        save()
        if (!settings.isConfigured) return toast("请先填写 Bot Token 和 Chat ID")
        val subId = defaultSmsSubId()
        val sample = IncomingSms(
            from = "10086（测试）",
            body = "这是一条测试消息。收到它说明 Bot 配置正确，" +
                (if (settings.enabled) "" else "打开「转发到 Telegram」后，") + "真实短信会以同样的格式转发过来。",
            receivedAt = System.currentTimeMillis(),
            subId = subId,
            slot = -1,
        )
        val text = Forwarder.format(sample, SimInfo.describeRecipient(this, subId, -1))
        val api = settings.telegram()
        val chat = settings.chatId
        runInBackground(button, { api.sendMessage(chat, text) }) { result ->
            result.onSuccess {
                ForwardLog.add(this, null, "测试消息", "已发送")
                toast("测试消息已发送，去 Telegram 看看")
            }.onFailure {
                val reason = Errors.describe(it)
                ForwardLog.add(this, null, "测试消息", "失败：$reason")
                showDialog("发送失败", reason)
            }
        }
    }

    private fun defaultSmsSubId(): Int {
        val id = SubscriptionManager.getDefaultSmsSubscriptionId()
        return if (id >= 0) id else SimInfo.activeSims(this)?.firstOrNull()?.subId ?: -1
    }

    /** Copies the form into Settings. */
    private fun save() {
        val before = settings.telegramOn
        settings.token = token.text.toString()
        settings.chatId = chatId.text.toString()
        refreshStatus()
        if (settings.telegramOn != before) Web.ifPaired(this) { wake() } // only with a bot the page has a switch
    }

    // ---- Permissions & system settings ----

    /** [sending]: also what only the web page needs. */
    private fun missingPermissions(sending: Boolean): Array<String> {
        // The debug build does without those for SMS.
        val declared = packageManager.getPackageInfo(packageName, PackageManager.GET_PERMISSIONS).requestedPermissions.orEmpty()
        return listOfNotNull(
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.SEND_SMS.takeIf { sending },
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.READ_PHONE_NUMBERS,
        ).filter { it in declared && !SimInfo.granted(this, it) }.toTypedArray()
    }

    private fun requestPerms() {
        val missing = missingPermissions(sending = settings.pairing != null)
        if (missing.isEmpty()) return toast("权限都已授予")
        requestPermissions(missing, REQ_PERMISSIONS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        refreshStatus()
        if (requestCode == REQ_CONNECT) return pair()
        if (requestCode == REQ_NOTIFICATIONS) {
            Web.attempt { calls?.pair(mayAsk = false) }
            return
        }
        if (requestCode == REQ_SHARING) return // it works without it too
        val denied = permissions.filterIndexed { i, _ -> grantResults.getOrNull(i) != PackageManager.PERMISSION_GRANTED }
        // No rationale after a denial means the system won't ask again (or the setting is restricted).
        if (denied.isNotEmpty() && denied.none { shouldShowRequestPermissionRationale(it) }) {
            AlertDialog.Builder(this)
                .setTitle("需要手动开启权限")
                .setMessage("请在应用设置 → 权限里开启「短信」和「电话」。\n\n如果开关是灰色的，在应用信息页右上角 ⋮ 选择「允许受限制的设置」后再开。")
                .setPositiveButton("打开应用设置") { _, _ -> openAppDetails() }
                .setNegativeButton("取消", null)
                .show()
        }
    }

    @SuppressLint("BatteryLife")
    private fun openBatterySettings() {
        if (PhoneInfo.batteryExempt(this)) {
            toast("已经不受电池优化限制")
            return
        }
        open(Intent(SystemSettings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }

    private fun setMarkRead(on: Boolean) {
        if (on && Telephony.Sms.getDefaultSmsPackage(this) in SMS_APPS_WITHOUT_READ_BUTTON) {
            markRead.isChecked = false
            showDialog(
                "这台手机的短信 App 不支持",
                "Android 只允许默认短信 App 修改已读状态，本 App 只能代你点短信通知上的「标记为已读」。\n\n" +
                    "这台手机的默认短信 App 是系统自带的「信息」，它的通知上没有这个按钮。",
            )
            return
        }
        settings.markRead = on
        refreshStatus()
        if (on && !MarkRead.hasAccess(this)) {
            AlertDialog.Builder(this)
                .setTitle("需要「通知使用权」")
                .setMessage(
                    "Android 只允许默认短信 App 修改已读状态，所以转发或上传成功后，本 App 会代你点短信通知上的「标记为已读」。\n\n" +
                        "系统授权后，本 App 能看到所有通知，但它只查看默认短信 App 的通知，不保存也不上传。"
                )
                .setPositiveButton("去授权") { _, _ -> openNotificationAccess() }
                .setNegativeButton("取消") { dialog, _ -> dialog.cancel() }
                .setOnCancelListener { markRead.isChecked = false }
                .show()
        }
    }

    private fun openNotificationAccess() {
        open(
            Intent(SystemSettings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(
                SystemSettings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
                MarkRead.component(this).flattenToString(),
            )
        )
    }

    private fun openAppDetails() {
        open(Intent(SystemSettings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
    }

    fun open(intent: Intent, otherwise: () -> Unit = { toast("这台手机上打不开这个设置页") }) {
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            otherwise()
        } catch (_: SecurityException) {
            otherwise()
        }
    }

    // ---- Rendering ----

    private fun refreshStatus() {
        // Each way is optional: one that is not set up is nothing to warn about.
        val telegram = settings.telegramOn
        val web = settings.server != null
        val checks = listOfNotNull(
            SimInfo.granted(this, Manifest.permission.RECEIVE_SMS) to "接收短信权限",
            if (web) PhoneSms(this).allowed() to "发送短信权限（在网页上发短信用）" else null,
            SimInfo.granted(this, Manifest.permission.READ_PHONE_STATE) to "电话权限（识别收件号码）",
            PhoneInfo.batteryExempt(this) to "不受电池优化限制",
            if (settings.markRead) MarkRead.hasAccess(this) to "通知使用权（用来标记已读）" else null,
        )
        val headline = when {
            telegram != true && !web -> "还没有设置好：请连接网页，或者配置并打开 Telegram，否则收到的短信哪里都不会去。"
            !checks.all { it.first } -> "还有几项没完成："
            telegram == null -> "一切就绪：收到短信会传到网页。"
            !telegram -> "一切就绪：收到短信只传到网页，Telegram 转发已关闭。"
            web -> "一切就绪：收到短信会转发到 Telegram，也会传到网页。"
            else -> "一切就绪：收到短信会转发到 Telegram。"
        }
        val lines = checks.map { (ok, label) -> (if (ok) "✅ " else "⚠️ ") + label }
        // Nothing on this screen changes that, so it is no reason to say that something is missing.
        val codes = "ℹ️ 有两种格式的验证码短信会被 Android 17 扣下，只能在手机上看".takeIf { PhoneInfo.getsAllCodes(this) == false }
        status.text = (listOf(headline) + lines + listOfNotNull(codes)).joinToString("\n")
    }

    // ---- Helpers ----

    fun onClick(id: Int, action: (Button) -> Unit) {
        val button = findViewById<Button>(id)
        button.setOnClickListener { action(button) }
    }

    fun <T> runInBackground(button: Button, work: () -> T, done: (Result<T>) -> Unit) {
        button.isEnabled = false
        executor.execute {
            val result = runCatching(work)
            runOnUiThread {
                button.isEnabled = true
                if (!isFinishing && !isDestroyed) done(result)
            }
        }
    }

    fun showDialog(title: String, message: String) {
        AlertDialog.Builder(this).setTitle(title).setMessage(message).setPositiveButton("好", null).show()
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()

    companion object {
        private const val REQ_PERMISSIONS = 1
        private const val REQ_CONNECT = 2
        const val REQ_NOTIFICATIONS = 3
        const val REQ_SHARING = 4

        /** AOSP / LineageOS Messaging: its notifications only offer "reply". */
        private val SMS_APPS_WITHOUT_READ_BUTTON = setOf("com.android.messaging")
    }
}
