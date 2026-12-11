package com.learngraph.mobile.notify

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class BackgroundPollBudgetTest {
    @Test fun finishesSuccessfulBroadcastExactlyOnce() = runBlocking {
        var finished = 0
        BackgroundPollBudget().run({ finished++ }) { delay(100) }
        assertEquals(1, finished)
    }

    @Test fun totalDeadlineCoversAllRequestsAndAlwaysFinishesBroadcast() = runBlocking {
        var finished = 0
        var requests = 0
        BackgroundPollBudget(200).run({ finished++ }) { repeat(100) { requests++; delay(80) } }
        assertEquals(1, finished)
        assertTrue(requests in 1..3)
    }

    @Test fun failureStillFinishesAndReleasesTheSingleFlightLock() = runBlocking {
        val budget = BackgroundPollBudget()
        var finished = 0
        try { budget.run({ finished++ }) { error("network failure") } } catch (_: IllegalStateException) { }
        budget.run({ finished++ }) { }
        assertEquals(2, finished)
    }

    @Test fun overlappingAlarmDoesNotCreateMoreRequests() = runBlocking {
        val budget = BackgroundPollBudget()
        val hold = CompletableDeferred<Unit>()
        var requests = 0
        var finished = 0
        val first = launch(start = CoroutineStart.UNDISPATCHED) { budget.run({ finished++ }) { requests++; hold.await() } }
        budget.run({ finished++ }) { requests++ }
        assertEquals(1, requests)
        assertEquals(1, finished)
        hold.complete(Unit)
        first.join()
        assertEquals(2, finished)
    }

    @Test fun cancellationFinishesAndAllowsTheNextAlarm() = runBlocking {
        val budget = BackgroundPollBudget()
        var finished = 0
        val first = launch(start = CoroutineStart.UNDISPATCHED) { budget.run({ finished++ }) { awaitCancellation() } }
        first.cancel()
        first.join()
        budget.run({ finished++ }) { }
        assertEquals(2, finished)
    }
}
