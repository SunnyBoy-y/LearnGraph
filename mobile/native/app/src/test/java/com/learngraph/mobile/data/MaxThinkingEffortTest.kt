package com.learngraph.mobile.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class MaxThinkingEffortTest {
    @Test fun maxRoundTripsThroughWebAndRequestWithoutBecomingXhigh() {
        val options = ComposerOptions(thinkingMode = "max", thinkingMappingVersion = 2)
        val restored = ComposerOptions.fromWebPrefs(options.toWebPrefs())!!
        assertEquals("max", restored.thinkingMode)
        assertEquals("max", Json.parseToJsonElement(restored.toBody("hello")).jsonObject["thinking_mode"]!!.jsonPrimitive.content)
    }
}
