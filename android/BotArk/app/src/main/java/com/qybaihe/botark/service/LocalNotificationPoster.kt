package com.qybaihe.botark.service

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.qybaihe.botark.MainActivity
import com.qybaihe.botark.R
import com.qybaihe.botark.tr

/**
 * Thin Android wrapper around [LocalNotificationPlanner] output: owns the
 * notification channels, checks `POST_NOTIFICATIONS` on API 33+, and builds
 * tap-to-open `PendingIntent`s that deep-link into [MainActivity].
 */
class LocalNotificationPoster(private val context: Context) {
    private val manager = NotificationManagerCompat.from(context.applicationContext)

    fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        val messages = NotificationChannel(
            CHANNEL_MESSAGES,
            tr("消息与审批"),
            NotificationManager.IMPORTANCE_DEFAULT
        )
        val approvals = NotificationChannel(
            CHANNEL_APPROVALS,
            tr("审批"),
            NotificationManager.IMPORTANCE_HIGH
        )
        nm.createNotificationChannels(listOf(messages, approvals))
    }

    fun hasPermission(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    fun apply(plan: NotificationPlan) {
        if (plan.toCancelIds.isNotEmpty()) {
            for (id in plan.toCancelIds) {
                manager.cancel(LocalNotificationPlanner.androidNotificationId(id))
            }
        }
        if (plan.toPost.isEmpty() || !hasPermission()) return
        ensureChannels()
        for (item in plan.toPost) {
            val notifId = LocalNotificationPlanner.androidNotificationId(item.id)
            val isApproval = item.kind != LocalNotificationKind.MESSAGE
            val notification = NotificationCompat.Builder(
                context,
                if (isApproval) CHANNEL_APPROVALS else CHANNEL_MESSAGES
            )
                .setSmallIcon(R.drawable.ic_stat_botark)
                .setContentTitle(item.title)
                .setContentText(item.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(item.body))
                .setPriority(if (isApproval) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
                .setCategory(if (isApproval) NotificationCompat.CATEGORY_STATUS else NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(contentIntent(item.target, notifId))
                .build()
            runCatching { manager.notify(notifId, notification) }
        }
    }

    fun cancelAll() {
        manager.cancelAll()
    }

    private fun contentIntent(target: NotificationTarget, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            when (target) {
                NotificationTarget.Approvals -> putExtra(MainActivity.EXTRA_NOTIF_TAB, MainActivity.NOTIF_TAB_APPROVALS)
                is NotificationTarget.BotChat -> {
                    putExtra(MainActivity.EXTRA_NOTIF_TAB, MainActivity.NOTIF_TAB_CHATS)
                    putExtra(MainActivity.EXTRA_NOTIF_BOT_ID, target.botId)
                }
                is NotificationTarget.RoomChat -> {
                    putExtra(MainActivity.EXTRA_NOTIF_TAB, MainActivity.NOTIF_TAB_ROOMS)
                    putExtra(MainActivity.EXTRA_NOTIF_ROOM_ID, target.roomId)
                }
            }
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    companion object {
        const val CHANNEL_MESSAGES = "botark_messages"
        const val CHANNEL_APPROVALS = "botark_approvals"
    }
}
