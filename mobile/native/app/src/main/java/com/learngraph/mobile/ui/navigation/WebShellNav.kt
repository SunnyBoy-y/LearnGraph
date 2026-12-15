package com.learngraph.mobile.ui.navigation

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.learngraph.mobile.LearnGraphApp
import com.learngraph.mobile.MainActivity
import com.learngraph.mobile.data.AuthStore
import com.learngraph.mobile.ui.connect.ConnectScreen
import com.learngraph.mobile.ui.connect.ServerAddress
import com.learngraph.mobile.ui.downloads.DownloadsScreen
import com.learngraph.mobile.ui.web.WebAppScreen
import com.learngraph.mobile.util.ShortcutActions
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** The 0.16 web client remains independent from the native conversation UI. */
@Composable
fun WebShellNav(startAtConnect: Boolean) {
    val context = LocalContext.current
    val app = context.applicationContext as LearnGraphApp
    val stored by app.authStore.state.collectAsState(initial = null)
    var ready by remember { mutableStateOf<AuthStore.AuthState?>(null) }
    LaunchedEffect(stored) {
        stored?.let {
            app.api.baseUrl = it.baseUrl
            app.api.token = it.token
            app.api.workspaceId = it.workspaceId
            app.api.deviceId = it.deviceId
            ready = it
        }
    }
    val auth = ready
    if (auth == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        return
    }
    val nav = rememberNavController()
    val scope = rememberCoroutineScope()
    val start = remember { if (ServerAddress.opensSavedPage(auth.baseUrl, startAtConnect)) "web" else "connection" }
    var error by rememberSaveable { mutableStateOf<String?>(null) }
    val epoch by MainActivity.navigationEpoch.collectAsState()
    fun openConnection(message: String? = null) {
        error = message
        nav.navigate("connection") { launchSingleTop = true }
    }
    LaunchedEffect(epoch) {
        val pending = context.getSharedPreferences("lg_shortcuts", android.content.Context.MODE_PRIVATE)
            .getString("pending_action", "")
        if (pending == ShortcutActions.ACTION_CONNECT) {
            ShortcutActions.consume(context)
            openConnection()
        } else if (epoch > 0 && ServerAddress.opensSavedPage(auth.baseUrl, false)) {
            nav.navigate("web") { launchSingleTop = true; popUpTo("web") { inclusive = false } }
        }
    }
    NavHost(navController = nav, startDestination = start) {
        composable("connection") {
            ConnectScreen(initialError = error, onConnected = {
                scope.launch {
                    val connected = app.authStore.state.first()
                    app.api.baseUrl = connected.baseUrl
                    app.api.token = connected.token
                    app.api.workspaceId = connected.workspaceId
                    app.api.deviceId = connected.deviceId
                    ready = connected
                    error = null
                    nav.navigate("web") { popUpTo(0) { inclusive = true } }
                }
            })
        }
        composable("web") {
            WebAppScreen(
                initialAuth = auth,
                remoteOnly = true,
                navigationEpoch = epoch,
                onOpenConnectionSettings = { openConnection() },
                onConnectionError = { openConnection(it) },
                onLoadFailed = { openConnection("网页加载失败，请检查网络或修改服务器地址") },
                onBackToNative = { (context as? android.app.Activity)?.finish() },
                onOpenDownloads = { nav.navigate("downloads") },
            )
        }
        composable("downloads") { DownloadsScreen(onBack = { nav.popBackStack() }) }
    }
}
