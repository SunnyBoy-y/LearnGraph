package com.learngraph.mobile.ui.web

import java.net.URI

internal object WebDownloadPolicy {
    fun resolve(url: String, pageUrl: String): String? = runCatching {
        URI(pageUrl).resolve(url).takeIf {
            it.scheme?.lowercase() in setOf("http", "https", "blob", "data")
        }?.toString()
    }.getOrNull()

    fun sameOrigin(url: String, baseUrl: String): Boolean = runCatching {
        val target = URI(url)
        val base = URI(baseUrl)
        fun port(uri: URI) = if (uri.port != -1) uri.port else if (uri.scheme.equals("https", true)) 443 else 80
        target.scheme?.lowercase() in setOf("http", "https") &&
            target.scheme.equals(base.scheme, true) && target.host != null &&
            target.host.equals(base.host, true) && port(target) == port(base)
    }.getOrDefault(false)
}
