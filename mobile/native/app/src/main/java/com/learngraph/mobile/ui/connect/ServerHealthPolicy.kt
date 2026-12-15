package com.learngraph.mobile.ui.connect

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

object ServerHealthPolicy {
    fun accepts(raw: String): Boolean = runCatching {
        val profile = Json.parseToJsonElement(raw).jsonObject["deployment_profile"] as? JsonPrimitive
        profile != null && profile.isString && profile.content.isNotBlank()
    }.getOrDefault(false)
}
