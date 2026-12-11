package com.learngraph.mobile.data

import java.net.URI

internal object DownloadRoutingPolicy {
    fun useSystem(url: String, token: String?, workspace: String?, device: String?, cookie: String?): Boolean =
        runCatching { URI(url).scheme?.lowercase() in setOf("http", "https") }.getOrDefault(false) &&
            listOf(token, workspace, device, cookie).all { it.isNullOrBlank() }
}
