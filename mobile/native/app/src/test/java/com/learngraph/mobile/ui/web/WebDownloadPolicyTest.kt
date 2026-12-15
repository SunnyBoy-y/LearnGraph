package com.learngraph.mobile.ui.web

import org.junit.Assert.*
import org.junit.Test

class WebDownloadPolicyTest {
    private val server = "https://example.com:23350"

    @Test fun resolvesRelativeFilePaths() {
        assertEquals("$server/api/v1/files/id/content", WebDownloadPolicy.resolve("/api/v1/files/id/content", "$server/w/workspace/chat/new"))
        assertEquals("$server/report.txt", WebDownloadPolicy.resolve("report.txt", "$server/"))
    }

    @Test fun preservesBlobAndDataForWebViewInsteadOfHttp() {
        assertEquals("blob:$server/uuid", WebDownloadPolicy.resolve("blob:$server/uuid", server))
        assertEquals("data:text/plain;base64,aGk=", WebDownloadPolicy.resolve("data:text/plain;base64,aGk=", server))
    }

    @Test fun rejectsUnsupportedSchemes() {
        for (url in listOf("javascript:alert(1)", "file:///data/private", "content://private/one", "intent://app", "not a valid uri")) {
            assertNull(WebDownloadPolicy.resolve(url, server))
        }
    }

    @Test fun credentialsRequireExactOriginIncludingSchemeAndPort() {
        assertTrue(WebDownloadPolicy.sameOrigin("$server/api/v1/files/id/content", server))
        assertTrue(WebDownloadPolicy.sameOrigin("https://EXAMPLE.com:23350/", server))
        assertTrue(WebDownloadPolicy.sameOrigin("https://example.com:443/file", "https://example.com"))
        for (url in listOf("https://example.com/", "http://example.com:23350/file", "https://example.com.evil.test:23350/file", "https://example.com@evil.test:23350/file", "blob:$server/uuid", "file:///private")) {
            assertFalse(url, WebDownloadPolicy.sameOrigin(url, server))
        }
    }
}
