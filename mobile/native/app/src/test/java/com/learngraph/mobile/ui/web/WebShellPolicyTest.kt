package com.learngraph.mobile.ui.web

import org.junit.Assert.*
import org.junit.Test

class WebShellPolicyTest {
    private val server = "https://learn.example:8443"

    @Test fun normalizesOriginsWithoutAcceptingCredentials() {
        assertEquals("https://learn.example", WebShellPolicy.origin("https://LEARN.example:443/w/a"))
        assertEquals("http://learn.example", WebShellPolicy.origin("http://learn.example:80"))
        assertNull(WebShellPolicy.origin("https://user:password@learn.example"))
        assertNull(WebShellPolicy.origin("file:///assets/main-12345678.js"))
        assertNull(WebShellPolicy.origin("javascript:alert(1)"))
    }

    @Test fun cachesOnlyVersionedSameOriginGetAssets() {
        assertTrue(WebShellPolicy.cacheableAsset("$server/assets/index-ABc_1234.js", server, "GET"))
        assertTrue(WebShellPolicy.cacheableAsset("$server/assets/font-12345678.woff2", server, "GET"))
        for (url in listOf("$server/assets/main.js", "$server/api/files/index-12345678.js",
            "$server/assets/index-12345678.js?token=secret", "$server/assets/%2e%2e/index-12345678.js",
            "http://learn.example:8443/assets/index-12345678.js", "https://other.example/assets/index-12345678.js",
            "https://learn.example/assets/index-12345678.js", "$server/w/workspace/chat/session")) {
            assertFalse(url, WebShellPolicy.cacheableAsset(url, server, "GET"))
        }
        assertFalse(WebShellPolicy.cacheableAsset("$server/assets/index-12345678.js", server, "POST"))
    }

    @Test fun restoresOnlySafeWorkspaceRoutes() {
        assertTrue(WebShellPolicy.restorableRoute("$server/w/workspace/chat/session", server))
        for (path in listOf("/api/v1/sessions", "/auth/login", "/w/aa/chat/../admin", "/w/aa/chat?token=secret", "/w/aa/chat#auth", "/w/%2e%2e/chat")) {
            assertFalse(path, WebShellPolicy.restorableRoute("$server$path", server))
        }
        assertFalse(WebShellPolicy.restorableRoute("https://other.example/w/aa/chat", server))
    }
}
