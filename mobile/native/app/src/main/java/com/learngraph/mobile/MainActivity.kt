package com.learngraph.mobile

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.edit
import androidx.fragment.app.FragmentActivity
import com.learngraph.mobile.notify.ReplyNotifier
import com.learngraph.mobile.ui.navigation.WebShellNav
import com.learngraph.mobile.ui.theme.LearnGraphTheme
import com.learngraph.mobile.ui.components.WebMotionConfig
import com.learngraph.mobile.ui.components.installWebCssMotionClock
import com.learngraph.mobile.util.PermissionGate
import com.learngraph.mobile.util.PhotoCapture
import com.learngraph.mobile.util.ShortcutActions
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import androidx.core.content.ContextCompat

/**
 * LearnGraph 相机版入口。
 *
 * 异形屏适配：
 *  - enableEdgeToEdge()：状态栏/导航栏透明，内容全屏延伸（API 35 起系统强制）
 *  - 各页面通过 Compose WindowInsets（statusBars/navigationBars/displayCutout）处理安全区
 *  - values-v27/styles.xml 已开启 windowLayoutInDisplayCutoutMode=shortEdges（挖孔/刘海）
 *
 * 回复通知（非常驻）：
 *  - onCreate 启动 AlarmManager 周期轮询（60s），无常驻服务/常驻通知
 *  - onResume/onPause 维护前台标志：仅 App 在后台且有新回复时弹通知
 *  - API 33+ 请求通知权限
 *
 * v0.11.0 增强：
 *  - 生物识别解锁（设置页开关开启后，冷启动需指纹/面容验证）
 *  - 长按图标快捷方式（新对话/记笔记/投递任务/切换服务器）
 *  - 拍照即问（PhotoCapture launcher 注册）
 *  - 分享收件箱快捷动作注入
 *
 * v0.16.0 权限口径（见 PermissionGate）：
 *  - 所有运行时权限申请走同一条串行队列。旧代码在 onCreate 里连发「通知」与
 *    「麦克风」两个申请，后发的会被系统静默丢弃（同一时刻只允许一个在途申请），
 *    直接导致网页里 getUserMedia 永远 "Permission denied"。
 *  - **麦克风不再在冷启动盲问**：改由用户真正点语音/听写时触发
 *    （WebMicPermissionBridge → PermissionGate），拒了也能反复再问。
 */
class MainActivity : FragmentActivity() {

    private val biometricExecutor by lazy { ContextCompat.getMainExecutor(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        PhotoCapture.init(this)
        // 权限统一闸门：必须在 onStart 之前注册（registerForActivityResult 的硬约束）
        PermissionGate.install(this)
        PhotoCapture.setWebView(null)
        ShortcutActions.register(this)
        // 从启动 Intent（快捷方式/分享）读取动作
        ShortcutActions.ingestFromIntent(this, intent)
        if (intent?.action == "com.learngraph.mobile.OPEN_SESSION") {
            val sessionId = intent.getStringExtra("session_id")
            if (!sessionId.isNullOrBlank()) {
                ShortcutActions.ingestOpenSession(this, sessionId)
            }
        }
        enableEdgeToEdge()
        installWebCssMotionClock()

        val shortcut = intent?.getStringExtra("lg.shortcut")
        if (shortcut == ShortcutActions.ACTION_CONNECT) {
            // 切换服务器：直接回连接页（WebShellNav 默认从 connect 开始）
            ReplyNotifier.start(this)
            requestNotifPermissionIfNeeded()
            setContent {
                LearnGraphTheme {
                    WebMotionConfig { WebShellNav(startAtConnect = true) }
                }
            }
            return
        }

        val biometricOn = prefs().getBoolean(KEY_BIOMETRIC, false)
        if (biometricOn && canUseBiometric() && savedInstanceState == null) {
            showBiometricGate { proceed() }
        } else {
            proceed()
        }
    }

    private fun proceed() {
        ReplyNotifier.start(this)
        requestNotifPermissionIfNeeded()
        setContent {
            LearnGraphTheme {
                WebMotionConfig { WebShellNav(startAtConnect = false) }
            }
        }
    }

    // ------------------------------------------------------------------ //
    // 生物识别门禁
    // ------------------------------------------------------------------ //

    private fun showBiometricGate(onSuccess: () -> Unit) {
        val prompt = BiometricPrompt(
            this,
            biometricExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    runOnUiThread { onSuccess() }
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    runOnUiThread {
                        if (errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                            errorCode == BiometricPrompt.ERROR_USER_CANCELED
                        ) {
                            Toast.makeText(this@MainActivity, "需要验证才能进入", Toast.LENGTH_SHORT).show()
                        } else {
                            Toast.makeText(this@MainActivity, "验证失败：$errString", Toast.LENGTH_SHORT).show()
                        }
                        finish()
                    }
                }

                override fun onAuthenticationFailed() {
                    runOnUiThread {
                        Toast.makeText(this@MainActivity, "验证失败，请重试", Toast.LENGTH_SHORT).show()
                    }
                }
            },
        )
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("LearnGraph 解锁")
            .setSubtitle("验证身份以访问你的私有数据")
            .setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_WEAK or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL,
            )
            .build()
        prompt.authenticate(info)
    }

    private fun canUseBiometric(): Boolean {
        val manager = BiometricManager.from(this)
        return when (manager.canAuthenticate(
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL,
        )) {
            BiometricManager.BIOMETRIC_SUCCESS -> true
            else -> false
        }
    }

    // ------------------------------------------------------------------ //
    // 设置（生物识别开关由连接页写入，这里读取）
    // ------------------------------------------------------------------ //

    companion object {
        const val PREFS = "lg_mobile"
        const val KEY_BIOMETRIC = "biometric_enabled"
        private val _navigationEpoch = MutableStateFlow(0)
        val navigationEpoch = _navigationEpoch.asStateFlow()
        private val _foregroundEpoch = MutableStateFlow(0)
        val foregroundEpoch = _foregroundEpoch.asStateFlow()
    }

    private fun prefs() = getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    override fun onResume() {
        super.onResume()
        if (_foregroundEpoch.value > 0 || !ReplyNotifier.appInForeground) _foregroundEpoch.value += 1
        // 把权限申请路由切回本页（内嵌浏览器可能刚在本页之上跑过）
        PermissionGate.activate(this)
        ReplyNotifier.setForeground(true)
    }

    override fun onPause() {
        super.onPause()
        // 传 context：后台化立即轮询一次（有新回复时尽快通知）
        ReplyNotifier.setForeground(false, this)
        // 后台前强制 Cookie 写盘（重启免登录）
        android.webkit.CookieManager.getInstance().flush()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // 快捷方式/分享在 App 已运行时点击 → 注入动作（网页版消费）
        ShortcutActions.ingestFromIntent(this, intent)
        // 通知「打开会话」→ 注入待打开会话
        if (intent?.action == "com.learngraph.mobile.OPEN_SESSION") {
            val sessionId = intent.getStringExtra("session_id")
            if (!sessionId.isNullOrBlank()) {
                ShortcutActions.ingestOpenSession(this, sessionId)
            }
        }
        _navigationEpoch.value += 1
    }

    override fun onDestroy() {
        PhotoCapture.release(this)
        PermissionGate.release(this)
        super.onDestroy()
    }

    /**
     * 通知权限（仅 API 33+ 需要）。
     *
     * 走 PermissionGate 而不是直接 `ActivityCompat.requestPermissions`：
     * 闸门保证同一时刻只有一个在途申请，不会再把别的权限申请挤掉。
     */
    private fun requestNotifPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < 33) return
        PermissionGate.request(Manifest.permission.POST_NOTIFICATIONS)
    }
}
