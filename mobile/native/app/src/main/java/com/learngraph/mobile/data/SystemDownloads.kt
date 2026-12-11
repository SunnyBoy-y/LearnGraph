package com.learngraph.mobile.data

import android.app.DownloadManager
import android.content.Context
import android.net.Uri
import android.os.Environment
import java.util.UUID

/** Public URLs need neither app-owned workers nor an in-app download surface. */
internal object SystemDownloads {
    fun enqueue(context: Context, url: String, name: String, mime: String?, userAgent: String?): String {
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        val suffix = UUID.randomUUID().toString().take(8)
        val destination = name.take(dot).take(160) + "-$suffix" + name.drop(dot).take(24)
        val request = DownloadManager.Request(Uri.parse(url))
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, destination)
            .setAllowedOverMetered(true)
        if (!mime.isNullOrBlank()) request.setMimeType(mime)
        if (!userAgent.isNullOrBlank()) request.addRequestHeader("User-Agent", userAgent)
        val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        return "system:${manager.enqueue(request)}"
    }
}
