package com.learngraph.mobile.ui.navigation

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import com.learngraph.mobile.LearnGraphApp
import com.learngraph.mobile.data.AuthStore
import com.learngraph.mobile.ui.connect.ConnectScreen
import com.learngraph.mobile.ui.downloads.DownloadsScreen
import com.learngraph.mobile.ui.web.WebAppScreen

object Routes {
    const val CONNECT = "connect"
    const val WEBAPP = "webapp"
    const val DOWNLOADS = "downloads"
}

/**
 * 极简纯网页外壳导航：
 *  - 未配置服务器 → 连接页（填地址，记住）
 *  - 已配置 → 直接全屏网页版（无原生底栏/控件，顶栏为很薄的白色）
 *
 * startAtConnect=true 时强制从连接页开始（「切换服务器」快捷方式使用）。
 */
@Composable
fun AppNav(startAtConnect: Boolean = false) {
    val context = LocalContext.current
    val app = context.applicationContext as LearnGraphApp

    val loadedAuth by app.authStore.state.collectAsState(initial = null)
    val authState = loadedAuth
    if (authState == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        return
    }

    LaunchedEffect(authState) {
        app.api.baseUrl = authState.baseUrl
        app.api.token = authState.token
        app.api.workspaceId = authState.workspaceId
        app.api.deviceId = authState.deviceId
    }

    // Wait for persisted settings before choosing the initial destination.
    val start = remember { if (startAtConnect || authState.baseUrl.isBlank()) Routes.CONNECT else Routes.WEBAPP }
    val navController = rememberNavController()

    NavHost(navController = navController, startDestination = start) {
        composable(Routes.CONNECT) {
            ConnectScreen(
                onConnected = {
                    navController.navigate(Routes.WEBAPP) { popUpTo(Routes.CONNECT) { inclusive = true } }
                },
            )
        }
        composable(Routes.WEBAPP) {
            var downloadsOpen by rememberSaveable { mutableStateOf(false) }
            Box(Modifier.fillMaxSize()) {
              WebAppScreen(
                initialAuth = authState,
                visible = !downloadsOpen,
                onOpenDownloads = { downloadsOpen = true },
                onLoadFailed = {
                    navController.navigate(Routes.CONNECT) { popUpTo(0) { inclusive = true } }
                },
              )
              if (downloadsOpen) {
                  DownloadsScreen(onBack = { downloadsOpen = false })
                  BackHandler { downloadsOpen = false }
              }
            }
        }
        composable(Routes.DOWNLOADS) {
            DownloadsScreen(onBack = { navController.popBackStack() })
        }
    }
}
