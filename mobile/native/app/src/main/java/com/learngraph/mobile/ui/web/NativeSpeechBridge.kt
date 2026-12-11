package com.learngraph.mobile.ui.web

import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.learngraph.mobile.util.NativeSpeechEngine
import org.json.JSONObject

/** Only the configured origin's top-level document can issue native speech commands. */
class NativeSpeechBridge(private val view: WebView, private val server: String) {
    private val engine = NativeSpeechEngine(view.context.applicationContext)
    private val script = view.context.assets.open("native-speech.js").bufferedReader().use { it.readText() }
    private var documentScript: androidx.webkit.ScriptHandler? = null
    private var installed = false

    fun install() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val origin = WebShellPolicy.origin(server) ?: return
        WebViewCompat.addWebMessageListener(view, "LearnGraphSpeech", setOf(origin)) { _, message, source, mainFrame, reply ->
            if (!mainFrame || WebShellPolicy.origin(source.toString()) != origin) return@addWebMessageListener
            val data = runCatching { JSONObject(message.data ?: "") }.getOrNull() ?: return@addWebMessageListener
            val respond: (JSONObject) -> Unit = { payload -> runCatching { reply.postMessage(payload.toString()) }; Unit }
            when (data.optString("type")) {
                "voices" -> engine.voices(respond)
                "speak" -> engine.speak(data, respond)
                "cancel" -> engine.stop()
            }
        }
        installed = true
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            documentScript = WebViewCompat.addDocumentStartJavaScript(view, script, setOf(origin))
        }
    }

    fun pageStarted() { engine.stop() }
    fun pageFinished() {
        if (installed && documentScript == null && WebShellPolicy.origin(view.url.orEmpty()) == WebShellPolicy.origin(server)) {
            view.evaluateJavascript(script, null)
        }
    }
    fun stop() { engine.stop() }
    fun close() {
        documentScript?.remove()
        if (installed) WebViewCompat.removeWebMessageListener(view, "LearnGraphSpeech")
        engine.close()
    }
}
