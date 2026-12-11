package com.learngraph.mobile.notify

import kotlinx.coroutines.withTimeout
import java.util.concurrent.atomic.AtomicBoolean

/** Broadcast work must finish before Android's foreground broadcast deadline, even when offline. */
internal class BoundedPoll(private val timeoutMillis: Long = 7_000) {
    private val running = AtomicBoolean(false)

    suspend fun run(finish: () -> Unit, work: suspend () -> Unit) {
        if (!running.compareAndSet(false, true)) { finish(); return }
        try {
            withTimeout(timeoutMillis) { work() }
        } finally {
            running.set(false)
            finish()
        }
    }
}
