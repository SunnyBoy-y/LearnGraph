package com.learngraph.mobile.ui.web

import android.content.Context
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.learngraph.mobile.data.AuthStore
import java.io.File
import java.security.MessageDigest

/** Last route only, not a second copy of credentials or conversation data. Excluded from cloud backup. */
class WebSessionState(private val root: File) {
    constructor(context: Context) : this(File(context.noBackupFilesDir, "web-session-v1"))
    init { root.mkdirs() }

    fun restore(auth: AuthStore.AuthState): String? = runCatching {
        val file = file(auth) ?: return null
        if (file.length() !in 1..4096 || System.currentTimeMillis() - file.lastModified() > 7L * 24 * 60 * 60 * 1000) return null
        file.readText().takeIf { accepts(it, auth) }
    }.getOrNull()

    fun save(url: String, auth: AuthStore.AuthState) {
        if (!accepts(url, auth)) return
        runCatching {
            file(auth)?.writeText(url)
            root.listFiles()?.sortedByDescending { it.lastModified() }?.drop(16)?.forEach { it.delete() }
        }
    }

    fun clear(auth: AuthStore.AuthState) { runCatching { file(auth)?.delete() } }

    fun install(view: WebView, server: String, auth: () -> AuthStore.AuthState) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val origin = WebShellPolicy.origin(server) ?: return
        WebViewCompat.addWebMessageListener(view, "LearnGraphPageState", setOf(origin)) { _, message, source, mainFrame, _ ->
            if (mainFrame && WebShellPolicy.origin(source.toString()) == origin) message.data?.let { save(it, auth()) }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(view, """
                (() => {
                  if (window !== window.top || !window.LearnGraphPageState) return;
                  const save = () => LearnGraphPageState.postMessage(location.href);
                  for (const method of ['pushState', 'replaceState']) {
                    const original = history[method];
                    history[method] = function(...args) { const result = original.apply(this, args); save(); return result; };
                  }
                  addEventListener('popstate', save);
                  addEventListener('pagehide', save);
                  document.addEventListener('visibilitychange', save);
                  save();
                })();
            """.trimIndent(), setOf(origin))
        }
    }

    private fun accepts(url: String, auth: AuthStore.AuthState): Boolean =
        !auth.token.isNullOrBlank() && !auth.workspaceId.isNullOrBlank() && url.length <= 4096 &&
            WebShellPolicy.restorableRoute(url, auth.baseUrl) &&
            java.net.URI(url).path.split('/').getOrNull(2) == auth.workspaceId

    private fun file(auth: AuthStore.AuthState): File? {
        if (auth.token.isNullOrBlank()) return null
        val identity = listOf(WebShellPolicy.origin(auth.baseUrl), auth.token, auth.workspaceId).joinToString("\n")
        val key = MessageDigest.getInstance("SHA-256").digest(identity.toByteArray()).joinToString("") { "%02x".format(it) }
        return File(root, key)
    }
}
