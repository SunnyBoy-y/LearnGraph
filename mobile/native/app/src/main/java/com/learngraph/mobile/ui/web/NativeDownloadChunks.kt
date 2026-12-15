package com.learngraph.mobile.ui.web

import android.content.Context
import android.webkit.JavascriptInterface
import com.learngraph.mobile.data.DownloadStore
import com.learngraph.mobile.util.DownloadNotificationAccess
import org.json.JSONObject
import java.util.UUID

/** The capability is injected only into the selected server's top-level document. */
internal class NativeDownloadChunks(private val context: Context) {
    val capability: String = UUID.randomUUID().toString()

    @JavascriptInterface
    fun begin(key: String, name: String, mime: String, size: String): String {
        if (key != capability) return "{}"
        if (!DownloadNotificationAccess.enabled(context)) return JSONObject().put("error", "请允许下载通知后重试").toString()
        return try {
            JSONObject().put("id", DownloadStore.beginChunked(context, name, mime, size.toLong(), capability)).toString()
        } catch (error: Exception) {
            JSONObject().put("error", error.message ?: "无法开始保存文件").toString()
        }
    }

    @JavascriptInterface
    fun append(key: String, id: String, base64: String): Boolean =
        key == capability && DownloadStore.appendChunked(id, capability, base64)

    @JavascriptInterface
    fun finish(key: String, id: String): Boolean =
        key == capability && DownloadStore.finishChunked(id, capability)

    @JavascriptInterface
    fun abort(key: String, id: String) {
        if (key == capability) DownloadStore.abortChunked(id, capability)
    }

    fun dispose() = DownloadStore.abortChunkedOwner(capability)
}
