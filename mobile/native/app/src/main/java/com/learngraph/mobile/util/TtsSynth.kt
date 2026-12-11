package com.learngraph.mobile.util

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONObject

/**
 * 文本朗读（B4 耳机自动朗读 / 网页版「朗读回复」）。
 *
 * 简单封装系统 TextToSpeech；初始化一次后复用。
 * 仅应朗读「最终回复正文」，避免朗读思维链/工具输出。
 */
object TtsSynth {

    private val main = Handler(Looper.getMainLooper())
    private var engine: NativeSpeechEngine? = null
    private var sequence = 0L

    fun speak(context: Context, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        main.post {
            val tts = engine ?: NativeSpeechEngine(context.applicationContext).also { engine = it }
            tts.stop()
            val generation = ++sequence
            val chunks = trimmed.chunked(3000).take(32)
            fun next(index: Int) {
                if (generation != sequence || index >= chunks.size) return
                tts.speak(JSONObject().put("id", "readback-$generation-$index").put("text", chunks[index])) { event ->
                    if (event.optString("type") == "end") next(index + 1)
                }
            }
            next(0)
        }
    }

    fun stop() {
        main.post { sequence++; engine?.stop() }
    }
}
