package com.learngraph.mobile.util

import org.junit.Assert.*
import org.junit.Test

class NativeSpeechEngineIdentityTest {
    @Test fun distinguishesVendorVoicesThatReuseTheSameName() {
        val ids = listOf("zh-Hans", "zh", "zh-Hant").map { nativeVoiceId("zh", it) }
        assertEquals(3, ids.toSet().size)
        assertEquals(nativeVoiceId("zh", "zh-Hans"), ids.first())
    }
}
