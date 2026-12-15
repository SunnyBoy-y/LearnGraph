package com.learngraph.mobile.notify

import java.io.IOException
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Response
import okio.Buffer

internal suspend fun Call.awaitNotificationBody(maxBytes: Long = 2L * 1024 * 1024): String? =
    suspendCancellableCoroutine { continuation ->
        val call = this
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, exception: IOException) {
                if (continuation.isActive) continuation.resume(null)
            }
            override fun onResponse(call: Call, response: Response) {
                val text = response.use {
                    if (!it.isSuccessful) return@use null
                    val body = it.body ?: return@use null
                    if (body.contentLength() > maxBytes) return@use null
                    try {
                        val buffer = Buffer()
                        val source = body.source()
                        while (buffer.size <= maxBytes) {
                            if (source.read(buffer, minOf(8192, maxBytes + 1 - buffer.size)) == -1L)
                                return@use buffer.readUtf8()
                        }
                        null
                    } catch (_: IOException) { null }
                }
                if (continuation.isActive) continuation.resume(text)
            }
        })
    }
