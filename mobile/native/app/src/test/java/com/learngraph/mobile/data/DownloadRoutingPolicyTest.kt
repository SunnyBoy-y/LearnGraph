package com.learngraph.mobile.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadRoutingPolicyTest {
    @Test fun publicHttpLinksUseSystemDownloader() {
        assertTrue(DownloadRoutingPolicy.useSystem("https://files.test/file.pdf", null, null, "", null))
        assertTrue(DownloadRoutingPolicy.useSystem("http://127.0.0.1:19228/file.bin", null, null, null, null))
    }
    @Test fun privateIdentityStaysOnRedirectGuardedClient() {
        for (values in listOf(listOf("token", null, null, null), listOf(null, "workspace", null, null),
            listOf(null, null, "device", null), listOf(null, null, null, "session=cookie"))) {
            assertFalse(DownloadRoutingPolicy.useSystem("https://files.test/file", values[0], values[1], values[2], values[3]))
        }
    }
    @Test fun generatedAndUnsupportedSchemesAreNotSystemDownloads() {
        for (url in listOf("blob:https://files.test/id", "data:text/plain,hi", "file:///private", "javascript:alert(1)", "not a URL")) {
            assertFalse(DownloadRoutingPolicy.useSystem(url, null, null, null, null))
        }
    }
}
