package dev.smsrelay

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SubscriptionInfo
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager

/** Works out which SIM (and which of the user's own numbers) an SMS arrived on. */
object SimInfo {

    data class Sim(val slot: Int, val subId: Int, val carrier: String)

    // AOSP puts both the public and the legacy keys; some vendor ROMs only one of them.
    private val SUB_KEYS = arrayOf(
        SubscriptionManager.EXTRA_SUBSCRIPTION_INDEX, "subscription", "subscription_id", "sub_id", "subId",
    )
    private val SLOT_KEYS = arrayOf(
        SubscriptionManager.EXTRA_SLOT_INDEX, "slot", "slot_id", "phone", "simSlot", "simId",
    )

    fun subIdFromIntent(intent: Intent): Int =
        firstInt(intent, SUB_KEYS)?.takeIf { it >= 0 && it != Int.MAX_VALUE } ?: -1

    fun slotFromIntent(intent: Intent): Int = firstInt(intent, SLOT_KEYS)?.takeIf { it in 0..7 } ?: -1

    /** e.g. "+8613800138000（卡1 · 中国移动）", or "卡1 · 中国移动（未识别到号码）" when the system won't say. */
    fun describeRecipient(context: Context, subId: Int, slot: Int): String {
        val info = findSubscription(context, subId, slot)
        val slotIndex = info?.simSlotIndex ?: slot
        val number = info?.let { numberOf(context, it) }.orEmpty()
        val label = listOfNotNull(
            slotIndex.takeIf { it >= 0 }?.let { "卡${it + 1}" },
            info?.carrierName?.toString()?.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        return when {
            number.isNotBlank() && label.isNotBlank() -> "$number（$label）"
            number.isNotBlank() -> number
            label.isNotBlank() -> "$label（未识别到号码）"
            else -> "未知"
        }
    }

    /** Active SIMs, or null when READ_PHONE_STATE hasn't been granted. */
    fun activeSims(context: Context): List<Sim>? {
        if (!granted(context, Manifest.permission.READ_PHONE_STATE)) return null
        val sm = context.getSystemService(SubscriptionManager::class.java) ?: return emptyList()
        return try {
            sm.activeSubscriptionInfoList.orEmpty()
                .sortedBy { it.simSlotIndex }
                .map { Sim(it.simSlotIndex, it.subscriptionId, it.carrierName?.toString().orEmpty()) }
        } catch (_: SecurityException) {
            null
        }
    }

    /** The same SIMs with everything the server wants to know about them. */
    fun lines(context: Context): List<Line>? {
        if (!granted(context, Manifest.permission.READ_PHONE_STATE)) return null
        val telephony = context.getSystemService(TelephonyManager::class.java)
        return try {
            context.getSystemService(SubscriptionManager::class.java).activeSubscriptionInfoList.orEmpty().map {
                Line(
                    it.subscriptionId, it.simSlotIndex, it.carrierName?.toString().orEmpty(), it.displayName?.toString().orEmpty(),
                    numberOf(context, it),
                    // Where Android looks too when it decides whether a number is a short one.
                    telephony.createForSubscriptionId(it.subscriptionId).simCountryIso.orEmpty().lowercase(),
                )
            }
        } catch (_: SecurityException) {
            null
        }
    }

    fun granted(context: Context, permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun findSubscription(context: Context, subId: Int, slot: Int): SubscriptionInfo? {
        if (!granted(context, Manifest.permission.READ_PHONE_STATE)) return null
        val sm = context.getSystemService(SubscriptionManager::class.java) ?: return null
        return try {
            (if (subId >= 0) sm.getActiveSubscriptionInfo(subId) else null)
                ?: (if (slot >= 0) sm.getActiveSubscriptionInfoForSimSlotIndex(slot) else null)
                // The broadcast named no SIM: only safe to guess when there is exactly one.
                ?: sm.activeSubscriptionInfoList?.singleOrNull()
        } catch (_: SecurityException) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun numberOf(context: Context, info: SubscriptionInfo): String {
        if (Build.VERSION.SDK_INT >= 33 && granted(context, Manifest.permission.READ_PHONE_NUMBERS)) {
            try {
                val sm = context.getSystemService(SubscriptionManager::class.java)
                sm?.getPhoneNumber(info.subscriptionId)?.takeIf { it.isNotBlank() }?.let { return it }
            } catch (_: SecurityException) {
            }
        }
        return try {
            info.number.orEmpty()
        } catch (_: SecurityException) {
            ""
        }
    }

    @Suppress("DEPRECATION")
    private fun firstInt(intent: Intent, keys: Array<String>): Int? {
        val extras = intent.extras ?: return null
        for (key in keys) {
            if (!extras.containsKey(key)) continue
            when (val v = extras.get(key)) {
                is Number -> return v.toInt()
                is String -> v.toIntOrNull()?.let { return it }
            }
        }
        return null
    }
}
