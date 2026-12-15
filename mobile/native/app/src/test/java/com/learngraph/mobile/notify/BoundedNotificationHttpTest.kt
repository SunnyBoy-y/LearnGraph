package com.learngraph.mobile.notify

import java.io.IOException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody
import okio.Buffer
import okio.Timeout
import org.junit.Assert.*
import org.junit.Test

class BoundedNotificationHttpTest {
    private class FakeCall(val response: Response? = null, val failure: IOException? = null) : Call {
        var cancelled = false
        private var executed = false
        override fun request() = Request.Builder().url("https://example.test/").build()
        override fun timeout() = Timeout()
        override fun isExecuted() = executed
        override fun isCanceled() = cancelled
        override fun cancel() { cancelled = true }
        override fun clone(): Call = FakeCall(response, failure)
        override fun execute(): Response = error("Only asynchronous calls are supported")
        override fun enqueue(callback: Callback) {
            executed = true
            if (failure != null) callback.onFailure(this, failure)
            else if (response != null) callback.onResponse(this, response)
        }
    }

    private fun call(text: String, length: Long = text.length.toLong(), code: Int = 200): FakeCall {
        val body = object : ResponseBody() {
            private val bytes = Buffer().writeUtf8(text)
            override fun contentType() = null
            override fun contentLength() = length
            override fun source() = bytes
        }
        return FakeCall(Response.Builder().request(Request.Builder().url("https://example.test/").build())
            .protocol(Protocol.HTTP_1_1).code(code).message("Test").body(body).build())
    }

    @Test fun readsSmallBodyWithoutRequiringTheEntireSizeLimit() = runBlocking {
        assertEquals("notification", call("notification").awaitNotificationBody())
    }

    @Test fun readsChunkedBodyWithNoContentLength() = runBlocking {
        assertEquals("chunked", call("chunked", -1).awaitNotificationBody())
    }

    @Test fun rejectsOversizedChunkedBody() = runBlocking {
        assertNull(call("x".repeat(128), -1).awaitNotificationBody(64))
    }

    @Test fun ignoresHttpErrors() = runBlocking {
        assertNull(call("error", code = 503).awaitNotificationBody())
    }

    @Test fun deadlineCancelsTheActualHttpCall() = runBlocking {
        val pending = FakeCall()
        assertNull(withTimeoutOrNull(50) { pending.awaitNotificationBody() })
        assertTrue(pending.isCanceled())
    }

    @Test fun handlesNetworkFailure() = runBlocking {
        assertNull(FakeCall(failure = IOException("offline")).awaitNotificationBody())
    }

    @Test fun acceptsBodyAtTheExactLimit() = runBlocking {
        assertEquals("1234", call("1234").awaitNotificationBody(4))
    }
}
