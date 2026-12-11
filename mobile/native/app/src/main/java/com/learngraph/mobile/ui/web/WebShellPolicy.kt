package com.learngraph.mobile.ui.web

import java.net.URI

/** Deliberately excludes API data, authenticated downloads and unversioned resources. */
object WebShellPolicy {
    fun origin(value: String): String? = runCatching {
        val uri = URI(value)
        if (uri.scheme?.lowercase() !in setOf("http", "https") || uri.host.isNullOrBlank() || uri.userInfo != null) null
        else URI(uri.scheme.lowercase(), null, uri.host.lowercase(),
            if (uri.port == 80 && uri.scheme == "http" || uri.port == 443 && uri.scheme == "https") -1 else uri.port,
            null, null, null).toString()
    }.getOrNull()

    fun cacheableAsset(url: String, server: String, method: String): Boolean = runCatching {
        if (method != "GET" || origin(server) == null || origin(url) != origin(server)) return false
        val uri = URI(url)
        uri.rawQuery == null && uri.rawPath == uri.path &&
            Regex("^/assets/[A-Za-z0-9_~.-]+-[A-Za-z0-9_-]{8,}\\.(?:js|css|woff2?|ttf|png|webp|svg|jpg|jpeg|avif)$").matches(uri.path)
    }.getOrDefault(false)

    fun restorableRoute(url: String, server: String): Boolean = runCatching {
        origin(server) != null && origin(url) == origin(server) && URI(url).rawQuery == null &&
            URI(url).rawFragment == null && Regex("^/w/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_./-]*)?$").matches(URI(url).rawPath) &&
            URI(url).path.split('/').none { it == "." || it == ".." }
    }.getOrDefault(false)
}
