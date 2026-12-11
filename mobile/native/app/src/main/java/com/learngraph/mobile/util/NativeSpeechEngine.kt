package com.learngraph.mobile.util

import android.content.Context
import android.media.AudioAttributes
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/** All state, including asynchronous engine callbacks, is confined to the main thread. */
class NativeSpeechEngine(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private var engine: TextToSpeech? = null
    private var ready = false
    private var closed = false
    private var initialization = 0L
    private val waiting = mutableListOf<() -> Unit>()
    private val callbacks = mutableMapOf<String, (JSONObject) -> Unit>()
    private val initTimeout = Runnable { initializationFailed() }

    fun voices(reply: (JSONObject) -> Unit) = onMain {
        initialize {
            val voices = JSONArray()
            runCatching { engine?.voices }.getOrNull()?.sortedBy { it.name }?.forEach { voice ->
                voices.put(JSONObject().put("voiceURI", nativeVoiceId(voice.name, voice.locale.toLanguageTag()))
                    .put("name", "${voice.locale.getDisplayName(Locale.SIMPLIFIED_CHINESE)} (${voice.name})")
                    .put("lang", voice.locale.toLanguageTag()).put("localService", !voice.isNetworkConnectionRequired)
                    .put("default", voice == engine?.defaultVoice))
            }
            reply(JSONObject().put("type", "voices").put("voices", voices).put("available", ready))
        }
    }

    fun speak(request: JSONObject, reply: (JSONObject) -> Unit) = onMain {
        val id = request.optString("id")
        val text = request.optString("text")
        if (id.isBlank() || id.length > 160 || text.isBlank() || text.length > TextToSpeech.getMaxSpeechInputLength()) {
            reply(JSONObject().put("type", "error").put("id", id).put("error", "invalid-argument"))
            return@onMain
        }
        if (callbacks.size >= 64 || callbacks.containsKey(id)) {
            reply(JSONObject().put("type", "error").put("id", id).put("error", "synthesis-unavailable"))
            return@onMain
        }
        callbacks[id] = reply
        initialize {
            if (callbacks[id] == null) return@initialize
            val tts = engine
            if (!ready || tts == null) { event(id, "error", "synthesis-unavailable"); return@initialize }
            val lang = request.optString("lang").ifBlank {
                if (text.any { it in '\u3400'..'\u9FFF' || it in '\uF900'..'\uFAFF' }) "zh-CN" else "en-US"
            }
            val selected = runCatching {
                val requested = request.optString("voiceURI")
                tts.voices?.find { nativeVoiceId(it.name, it.locale.toLanguageTag()) == requested }
                    ?: tts.voices?.find { it.name == requested }
            }.getOrNull()
            if (selected != null) {
                if (tts.setVoice(selected) == TextToSpeech.ERROR) { event(id, "error", "voice-unavailable"); return@initialize }
            } else if (tts.setLanguage(Locale.forLanguageTag(lang)) < TextToSpeech.LANG_AVAILABLE) {
                event(id, "error", "language-unavailable"); return@initialize
            }
            tts.setSpeechRate(request.optDouble("rate", 1.0).takeIf { it.isFinite() }?.toFloat()?.coerceIn(0.1f, 10f) ?: 1f)
            tts.setPitch(request.optDouble("pitch", 1.0).takeIf { it.isFinite() }?.toFloat()?.coerceIn(0.1f, 2f) ?: 1f)
            val params = Bundle().apply {
                putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, request.optDouble("volume", 1.0).takeIf { it.isFinite() }?.toFloat()?.coerceIn(0f, 1f) ?: 1f)
            }
            if (tts.speak(text, TextToSpeech.QUEUE_ADD, params, id) == TextToSpeech.ERROR) event(id, "error", "synthesis-failed")
        }
    }

    fun stop() = onMain {
        callbacks.clear()
        // Canceled initialization work must not start speech later.
        runCatching { engine?.stop() }
    }

    fun close() = onMain {
        closed = true
        callbacks.clear()
        waiting.clear()
        main.removeCallbacks(initTimeout)
        runCatching { engine?.stop(); engine?.shutdown() }
        engine = null
        ready = false
    }

    private fun initialize(action: () -> Unit) {
        if (closed) return
        if (ready) { action(); return }
        waiting.add(action)
        if (engine != null) return
        val generation = ++initialization
        main.postDelayed(initTimeout, 15_000)
        runCatching {
            engine = TextToSpeech(context.applicationContext) { status -> main.post {
                if (closed || engine == null || generation != initialization) return@post
                main.removeCallbacks(initTimeout)
                ready = status == TextToSpeech.SUCCESS
                if (!ready) { initializationFailed(); return@post }
                engine?.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                engine?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(id: String) { onMain { event(id, "start") } }
                    override fun onDone(id: String) { onMain { event(id, "end") } }
                    @Deprecated("Android compatibility callback")
                    override fun onError(id: String) { onMain { event(id, "error", "synthesis-failed") } }
                    override fun onError(id: String, errorCode: Int) { onMain { event(id, "error", "synthesis-failed") } }
                    override fun onRangeStart(id: String, start: Int, end: Int, frame: Int) {
                        onMain { callbacks[id]?.invoke(JSONObject().put("type", "boundary").put("id", id).put("charIndex", start)) }
                    }
                })
                drain()
            } }
        }.onFailure { initializationFailed() }
    }

    private fun initializationFailed() {
        main.removeCallbacks(initTimeout)
        ready = false
        initialization++
        runCatching { engine?.shutdown() }
        engine = null
        drain()
    }

    private fun drain() {
        val work = waiting.toList()
        waiting.clear()
        work.forEach { it() }
    }

    private fun event(id: String, type: String, error: String? = null) {
        val callback = callbacks[id] ?: return
        if (type == "end" || type == "error") callbacks.remove(id)
        callback(JSONObject().put("type", type).put("id", id).also { if (error != null) it.put("error", error) })
    }

    private fun onMain(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) action() else main.post { action() }
    }
}

internal fun nativeVoiceId(name: String, language: String): String = "$name#$language"
