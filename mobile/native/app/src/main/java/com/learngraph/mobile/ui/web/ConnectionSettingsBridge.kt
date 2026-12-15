package com.learngraph.mobile.ui.web

import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** No connection controls are exposed to external origins or child frames. */
internal object ConnectionSettingsBridge {
    fun install(view: WebView, server: String, open: () -> Unit) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val origin = WebShellPolicy.origin(server) ?: return
        WebViewCompat.addWebMessageListener(view, "LearnGraphConnection", setOf(origin)) { _, message, source, mainFrame, _ ->
            if (mainFrame && WebShellPolicy.origin(source.toString()) == origin && message.data == "open") open()
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(view, script(view), setOf(origin))
        }
    }

    fun pageFinished(view: WebView, server: String) {
        if (WebDownloadPolicy.sameOrigin(view.url.orEmpty(), server)) view.evaluateJavascript(script(view), null)
    }

    private fun script(view: WebView) = view.context.assets.open("native-connection-menu.js").bufferedReader().use { it.readText() }
}
