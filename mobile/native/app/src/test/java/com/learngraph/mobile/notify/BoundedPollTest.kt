package com.learngraph.mobile.notify

import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean

class BoundedPollTest {
    @Test fun finishesExactlyOnceAndReleasesAfterFailure() = runBlocking {
        val poll = BoundedPoll()
        var finished = 0
        runCatching { poll.run({ finished++ }) { error("network error") } }
        poll.run({ finished++ }) { }
        assertEquals(2, finished)
    }

    @Test fun rejectsOverlappingBroadcastsWithoutStartingMoreNetworkWork() = runBlocking {
        val poll = BoundedPoll()
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        var finished = 0
        var requests = 0
        val job = launch { poll.run({ finished++ }) { requests++; entered.complete(Unit); release.await() } }
        entered.await()
        poll.run({ finished++ }) { requests++ }
        assertEquals(1, requests)
        assertEquals(1, finished)
        release.complete(Unit)
        job.join()
        assertEquals(2, finished)
    }

    @Test fun cancelsBlockingNetworkWorkWithinTheBroadcastBudget() = runBlocking {
        val poll = BoundedPoll(150)
        val interrupted = AtomicBoolean(false)
        var finished = 0
        val start = System.nanoTime()
        val failure = runCatching {
            poll.run({ finished++ }) {
                runInterruptible(Dispatchers.IO) {
                    try { Thread.sleep(60_000) } catch (error: InterruptedException) { interrupted.set(true); throw error }
                }
            }
        }.exceptionOrNull()
        assertTrue(failure is TimeoutCancellationException)
        assertTrue(interrupted.get())
        assertEquals(1, finished)
        assertTrue((System.nanoTime() - start) / 1_000_000 < 5_000)
    }
}
