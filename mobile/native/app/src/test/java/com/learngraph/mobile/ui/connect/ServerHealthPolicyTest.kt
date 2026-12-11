package com.learngraph.mobile.ui.connect

import org.junit.Assert.*
import org.junit.Test

class ServerHealthPolicyTest {
    @Test fun acceptsALiveLearnGraphDeployment() {
        assertTrue(ServerHealthPolicy.accepts("""{"deployment_profile":"self_hosted_team","registration_enabled":true}"""))
    }
    @Test fun rejectsCachedHtmlAndProxyErrorPages() {
        assertFalse(ServerHealthPolicy.accepts("<!doctype html><title>LearnGraph</title>"))
        assertFalse(ServerHealthPolicy.accepts("Bad Gateway"))
    }
    @Test fun rejectsUnrelatedAndMalformedJsonResponses() {
        listOf("{}", "[]", "null", "{", """{"deployment_profile":null}""", """{"deployment_profile":true}""",
            """{"deployment_profile":5}""", """{"deployment_profile":""}""").forEach {
            assertFalse(it, ServerHealthPolicy.accepts(it))
        }
    }
}
