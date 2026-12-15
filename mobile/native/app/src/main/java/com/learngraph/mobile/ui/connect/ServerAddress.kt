package com.learngraph.mobile.ui.connect

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object ServerAddress {
    fun normalize(input: String): String? {
        val value = input.trim()
        if (value.isEmpty() || value.any(Char::isWhitespace)) return null
        val candidate = if ("://" in value) value else "http://$value"
        val url = candidate.toHttpUrlOrNull() ?: return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.query != null || url.fragment != null) return null
        return url.toString().trimEnd('/')
    }

    fun opensSavedPage(savedAddress: String, forceSettings: Boolean): Boolean =
        !forceSettings && normalize(savedAddress) != null
}
