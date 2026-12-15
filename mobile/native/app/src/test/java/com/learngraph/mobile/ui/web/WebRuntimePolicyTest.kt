package com.learngraph.mobile.ui.web

import org.junit.Assert.*
import org.junit.Test

class WebRuntimePolicyTest {
    @Test fun initialNetworkRegistrationDoesNotRefreshThePage() {
        val state = DefaultNetworkState()
        assertNull(state.available(1))
        assertNull(state.available(1))
    }

    @Test fun networkRecoveryEmitsExactlyOneOnlineEvent() {
        val state = DefaultNetworkState()
        state.available(1)
        assertEquals(NetworkTransition.OFFLINE, state.lost(1))
        assertNull(state.lost(1))
        assertEquals(NetworkTransition.ONLINE, state.available(2))
        assertNull(state.available(2))
    }

    @Test fun delayedLossOfOldWifiDoesNotMarkNewCellularNetworkOffline() {
        val state = DefaultNetworkState()
        state.available(1)
        assertEquals(NetworkTransition.ONLINE, state.available(2))
        assertNull(state.lost(1))
        assertEquals(NetworkTransition.OFFLINE, state.lost(2))
    }

    @Test fun ignoresLossOfUnknownNetworks() {
        assertNull(DefaultNetworkState().lost(99))
    }

    @Test fun appOpenedWhileOfflineRecoversOnItsFirstAvailableNetwork() {
        val state = DefaultNetworkState()
        state.initiallyOffline()
        assertEquals(NetworkTransition.ONLINE, state.available(1))
    }

    @Test fun rendererRecoveryIsBoundedToAvoidCrashLoops() {
        val policy = RendererRecoveryPolicy()
        assertTrue(policy.allowAutomaticRecovery(0))
        assertTrue(policy.allowAutomaticRecovery(1000))
        assertFalse(policy.allowAutomaticRecovery(2000))
        assertTrue(policy.allowAutomaticRecovery(60_000))
        assertFalse(policy.allowAutomaticRecovery(60_001))
        assertTrue(policy.allowAutomaticRecovery(61_000))
    }
}
