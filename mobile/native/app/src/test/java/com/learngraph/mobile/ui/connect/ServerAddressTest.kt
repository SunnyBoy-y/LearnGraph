package com.learngraph.mobile.ui.connect

import org.junit.Assert.*
import org.junit.Test

class ServerAddressTest {
    @Test fun normalizesSavedServerAddresses() {
        assertEquals("http://192.168.1.5:18000", ServerAddress.normalize(" 192.168.1.5:18000/ "))
        assertEquals("https://example.test", ServerAddress.normalize("HTTPS://EXAMPLE.TEST/"))
        assertEquals("http://[::1]:18000", ServerAddress.normalize("http://[::1]:18000/"))
        assertEquals("https://example.test/learngraph", ServerAddress.normalize("https://example.test/learngraph/"))
    }

    @Test fun rejectsInvalidOrUnsafeAddresses() {
        listOf("", " ", "http://", "https://bad host.test", "ftp://example.test", "javascript:alert(1)",
            "https://example.test:99999", "https://user:password@example.test", "https://example.test?token=secret",
            "https://example.test/#fragment").forEach { assertNull(it, ServerAddress.normalize(it)) }
    }

    @Test fun savedAddressOpensTheWebpageWithoutRequiringNativeAuthentication() {
        assertTrue(ServerAddress.opensSavedPage("https://example.test", false))
    }

    @Test fun firstLaunchAndBrokenAddressOpenConnectionSettings() {
        assertFalse(ServerAddress.opensSavedPage("", false))
        assertFalse(ServerAddress.opensSavedPage("http://", false))
    }

    @Test fun explicitSettingsAlwaysOverridesTheSavedAddress() {
        assertFalse(ServerAddress.opensSavedPage("https://example.test", true))
    }
}
