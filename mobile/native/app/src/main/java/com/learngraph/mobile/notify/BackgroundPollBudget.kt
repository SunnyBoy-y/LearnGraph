package com.learngraph.mobile.notify

import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withTimeout

/** Bound the entire broadcast, not each of its potentially many HTTP requests. */
internal class BackgroundPollBudget(private val timeoutMs: Long = 8_000) {
    private val mutex = Mutex()

    suspend fun run(onFinished: () -> Unit = {}, work: suspend () -> Unit) {
        var acquired = false
        try {
            acquired = mutex.tryLock()
            if (!acquired) return
            try {
                withTimeout(timeoutMs) { work() }
            } catch (_: TimeoutCancellationException) {
                // A later alarm will resume polling; the current broadcast must finish.
            }
        } finally {
            if (acquired) mutex.unlock()
            onFinished()
        }
    }
}
