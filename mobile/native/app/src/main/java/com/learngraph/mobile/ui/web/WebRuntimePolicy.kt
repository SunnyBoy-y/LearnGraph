package com.learngraph.mobile.ui.web

internal enum class NetworkTransition { ONLINE, OFFLINE }

internal class DefaultNetworkState {
    private var current: Long? = null
    private var hasConnected = false

    fun initiallyOffline() { hasConnected = true }

    fun available(id: Long): NetworkTransition? {
        if (current == id) return null
        val transition = if (hasConnected) NetworkTransition.ONLINE else null
        current = id
        hasConnected = true
        return transition
    }

    fun lost(id: Long): NetworkTransition? {
        if (current != id) return null
        current = null
        return NetworkTransition.OFFLINE
    }
}

internal class RendererRecoveryPolicy {
    private val recoveries = ArrayDeque<Long>()

    fun allowAutomaticRecovery(nowMs: Long): Boolean {
        while (recoveries.isNotEmpty() && nowMs - recoveries.first() >= 60_000) recoveries.removeFirst()
        if (recoveries.size >= 2) return false
        recoveries.addLast(nowMs)
        return true
    }
}
