package com.learngraph.mobile.ui.web

import com.learngraph.mobile.data.AuthStore
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class WebSessionStateTest {
    @get:Rule val temporary = TemporaryFolder()
    private val auth = AuthStore.AuthState(baseUrl = "https://learn.example", token = "test-session", workspaceId = "workspace-a")
    private val route = "https://learn.example/w/workspace-a/chat/session-a"

    @Test fun persistsAndRestoresOnlyTheSameIdentity() {
        val store = WebSessionState(temporary.root)
        store.save(route, auth)
        assertEquals(route, WebSessionState(temporary.root).restore(auth))
        assertNull(store.restore(auth.copy(token = "other-account")))
        assertNull(store.restore(auth.copy(workspaceId = "workspace-b")))
        assertNull(store.restore(auth.copy(baseUrl = "http://learn.example")))
    }

    @Test fun doesNotStoreLoggedOutOrOtherWorkspaceRoutes() {
        val store = WebSessionState(temporary.root)
        store.save(route, auth.copy(token = null))
        store.save(route.replace("workspace-a", "workspace-b"), auth)
        store.save("https://other.example/w/workspace-a/chat/session-a", auth)
        assertTrue(temporary.root.listFiles()!!.isEmpty())
    }

    @Test fun removesLastRouteOnLogoutWithoutRemovingOtherScopes() {
        val store = WebSessionState(temporary.root)
        store.save(route, auth)
        store.save(route, auth.copy(token = "other-account"))
        store.clear(auth)
        assertNull(store.restore(auth))
        assertEquals(route, store.restore(auth.copy(token = "other-account")))
    }

    @Test fun rejectsExpiredAndOversizedState() {
        val store = WebSessionState(temporary.root)
        store.save(route, auth)
        val file = temporary.root.listFiles()!!.single()
        file.setLastModified(System.currentTimeMillis() - 8L * 24 * 60 * 60 * 1000)
        assertNull(store.restore(auth))
        file.writeText("x".repeat(4097))
        assertNull(store.restore(auth))
    }

    @Test fun boundsTheNumberOfSavedIdentities() {
        val store = WebSessionState(temporary.root)
        repeat(20) { store.save(route, auth.copy(token = "session-$it")) }
        assertEquals(16, temporary.root.listFiles()!!.size)
    }
}
