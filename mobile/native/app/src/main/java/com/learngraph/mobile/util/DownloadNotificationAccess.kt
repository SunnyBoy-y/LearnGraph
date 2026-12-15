package com.learngraph.mobile.util

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Toast
import androidx.core.app.NotificationManagerCompat
import java.lang.ref.WeakReference

/** Every download entry uses the same serialized, repeatable permission flow. */
object DownloadNotificationAccess {
    private val main = Handler(Looper.getMainLooper())
    private val waiting = mutableListOf<(Boolean) -> Unit>()
    private var requesting = false
    private var guidance = WeakReference<AlertDialog>(null)

    fun enabled(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= 33 && !PermissionGate.isGranted(context, Manifest.permission.POST_NOTIFICATIONS)) return false
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val blocked = Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel("lg_downloads")?.importance == NotificationManager.IMPORTANCE_NONE
        return NotificationManagerCompat.from(context).areNotificationsEnabled() && !blocked
    }

    fun run(context: Context, download: () -> Unit) = request(context) { if (it) download() }

    fun request(context: Context, result: (Boolean) -> Unit) {
        if (Looper.myLooper() != Looper.getMainLooper()) { main.post { request(context, result) }; return }
        if (Build.VERSION.SDK_INT >= 33 && !PermissionGate.isGranted(context, Manifest.permission.POST_NOTIFICATIONS)) {
            waiting.add(result)
            if (requesting) return
            requesting = true
            PermissionGate.request(Manifest.permission.POST_NOTIFICATIONS) { permission ->
                requesting = false
                val work = waiting.toList()
                waiting.clear()
                if (permission.granted) work.forEach { request(context, it) }
                else {
                    work.forEach { it(false) }
                    if (!permission.needsSystemSettings) Toast.makeText(context, "请允许通知后再次下载", Toast.LENGTH_SHORT).show()
                }
            }
            return
        }
        if (!enabled(context)) {
            result(false)
            if (guidance.get()?.isShowing == true) return
            var owner = context
            while (owner is ContextWrapper && owner !is Activity) owner = owner.baseContext
            val activity = owner as? Activity ?: return
            if (activity.isFinishing || activity.isDestroyed) return
            val dialog = AlertDialog.Builder(activity).setTitle("开启下载通知")
                .setMessage("下载进度和完成结果会显示在通知栏，请先允许通知。开启后回到应用再次下载。")
                .setNegativeButton("取消", null)
                .setPositiveButton("去设置") { _, _ ->
                    val intent = if (Build.VERSION.SDK_INT >= 26) {
                        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                        val channelBlocked = manager.getNotificationChannel("lg_downloads")?.importance == NotificationManager.IMPORTANCE_NONE
                        Intent(if (channelBlocked) Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS else Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                            .putExtra(Settings.EXTRA_CHANNEL_ID, "lg_downloads")
                    } else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${context.packageName}"))
                    runCatching { activity.startActivity(intent) }
                }.create()
            guidance = WeakReference(dialog)
            dialog.show()
            return
        }
        result(true)
    }
}
