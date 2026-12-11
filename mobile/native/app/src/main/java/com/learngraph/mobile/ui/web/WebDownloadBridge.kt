package com.learngraph.mobile.ui.web

import android.webkit.CookieManager
import android.webkit.WebView
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.learngraph.mobile.data.DownloadStore
import com.learngraph.mobile.BuildConfig
import org.json.JSONObject
import org.json.JSONTokener

/** Read the live tab's identity, not the native login snapshot from page creation. */
internal object WebDownloadBridge {
    private val mainHandler = Handler(Looper.getMainLooper())

    fun prepare(view: WebView, serverUrl: String) {
        val origin = NativeRendererPolicy.origin(serverUrl) ?: return
        if (BuildConfig.DEBUG) Log.d("LearnGraphDownload", "Preparing document download bridge")
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            val script = view.context.assets.open("native-download.js").bufferedReader().use { it.readText() }
            WebViewCompat.addDocumentStartJavaScript(view, script, setOf(origin))
        }
    }

    fun install(view: WebView) {
        val script = view.context.assets.open("native-download.js").bufferedReader().use { it.readText() }
        view.evaluateJavascript(script) { result ->
            if (BuildConfig.DEBUG) Log.d("LearnGraphDownload", "Download bridge install result: $result")
        }
    }

    fun download(
        view: WebView,
        serverUrl: String,
        url: String,
        fileName: String? = null,
        contentDisposition: String? = null,
        mimeType: String? = null,
        userAgent: String? = null,
    ) {
        // JavascriptInterface methods run off the UI thread; WebView APIs must not.
        mainHandler.post {
            val pageUrl = view.url ?: return@post
            if (!WebDownloadPolicy.sameOrigin(pageUrl, serverUrl)) return@post
            val resolved = WebDownloadPolicy.resolve(url, pageUrl) ?: return@post
            if (resolved.startsWith("blob:", true) || resolved.startsWith("data:", true)) {
                install(view)
                view.evaluateJavascript(
                    "window.__lgNativeDownload(${JSONObject.quote(resolved)},${JSONObject.quote(fileName ?: "download")})",
                    null,
                )
                return@post
            }
            val sameServer = WebDownloadPolicy.sameOrigin(resolved, serverUrl)
            val agent = userAgent ?: view.settings.userAgentString
            if (!sameServer) {
                DownloadStore.enqueue(view.context, resolved, contentDisposition, mimeType, agent, fileNameOverride = fileName)
                return@post
            }
            view.evaluateJavascript("""(function(){
                function read(key){try{var v=sessionStorage.getItem(key);if(v!==null)return v}catch(e){}try{return localStorage.getItem(key)}catch(e){return null}}
                return JSON.stringify({token:read('learngraph.access_token'),workspace:read('learngraph.workspace_id'),device:read('learngraph.device_id')});
            })()""") { result ->
                // A navigation while evaluating storage must never attach the old tab's identity.
                if (view.url != pageUrl) return@evaluateJavascript
                val credentials = runCatching {
                    val decoded = JSONTokener(result ?: "null").nextValue() as? String ?: return@runCatching null
                    JSONObject(decoded)
                }.getOrNull() ?: return@evaluateJavascript
                fun value(key: String) = if (credentials.isNull(key)) null else credentials.optString(key).takeIf { it.isNotBlank() }
                DownloadStore.enqueue(
                    view.context, resolved, contentDisposition, mimeType, agent,
                    authToken = value("token"), fileNameOverride = fileName,
                    workspaceId = value("workspace"), deviceId = value("device").orEmpty(),
                    cookie = CookieManager.getInstance().getCookie(resolved),
                )
            }
        }
    }
}
