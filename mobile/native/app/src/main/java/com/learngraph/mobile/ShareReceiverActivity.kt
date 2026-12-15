package com.learngraph.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import android.widget.TextView
import android.view.Gravity
import com.learngraph.mobile.data.ShareInbox
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 分享投喂接收器（Share Target）：
 *
 * 任意 App 通过系统分享（ACTION_SEND / ACTION_SEND_MULTIPLE）选择 LearnGraph
 * 时进入本页：
 *  - 文本（EXTRA_TEXT）→ 存收件箱（网页版自动填对话框）
 *  - 任意文件（EXTRA_STREAM）→ 复制到应用缓存 → 存收件箱（网页版自动上传为附件）
 *  - 多文件 → 逐条复制
 *
 * 文件在 IO 线程限量复制，保存成功后立即拉起主界面处理。
 */
class ShareReceiverActivity : Activity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(TextView(this).apply {
            text = "正在接收分享…"
            gravity = Gravity.CENTER
            setPadding(32, 64, 32, 64)
        })
        val incoming = intent
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                var saved = 0
                var failed = 0
                if (incoming?.action in listOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) {
                    var text = incoming?.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
                    val uris = linkedSetOf<Uri>()
                    @Suppress("DEPRECATION")
                    if (incoming?.action == Intent.ACTION_SEND_MULTIPLE) {
                        uris.addAll(incoming.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty())
                    } else {
                        incoming?.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)?.let(uris::add)
                    }
                    incoming?.clipData?.let { clip ->
                        if (text.isBlank()) text = (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).text?.toString() }
                            .distinct().joinToString("\n").trim()
                        repeat(clip.itemCount) { index ->
                            val item = clip.getItemAt(index)
                            item.uri?.let(uris::add)
                        }
                    }
                    val source = callingPackage.orEmpty()
                    if (text.isNotBlank()) { ShareInbox.addText(applicationContext, text, source); saved++ }
                    uris.forEach { uri ->
                        if (uri.scheme !in listOf("content", "file") ||
                            ShareInbox.addFile(applicationContext, uri, source, incoming?.type) == null) failed++ else saved++
                    }
                }
                saved to failed
            }
            val (saved, failed) = result
            Toast.makeText(this@ShareReceiverActivity, when {
                failed > 0 -> "已接收 $saved 条，$failed 个文件无法读取或超过 15 MiB，请重新分享"
                saved > 0 -> "已接收 $saved 条分享"
                else -> "没有可接收的内容，请选择文本或文件后重试"
            }, Toast.LENGTH_LONG).show()
            if (saved > 0) startActivity(Intent(this@ShareReceiverActivity, MainActivity::class.java)
                .setAction(ACTION_OPEN_INBOX)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            finish()
        }
    }

    override fun onDestroy() { scope.cancel(); super.onDestroy() }

    companion object { const val ACTION_OPEN_INBOX = "com.learngraph.mobile.OPEN_INBOX" }
}
