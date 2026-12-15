package com.learngraph.mobile

import android.app.DownloadManager
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.lifecycleScope
import com.learngraph.mobile.data.DownloadStore
import com.learngraph.mobile.util.DownloadNotificationAccess
import com.learngraph.mobile.util.PermissionGate
import java.io.File
import java.io.FileInputStream
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** Shell-only loopback fixture; does not access user identity or server files. */
class DownloadHarnessActivity : FragmentActivity() {
    private var downloadId: Long? = null
    private lateinit var status: TextView
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        PermissionGate.install(this)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 120, 24, 24) }
        status = TextView(this).apply { text = "下载通知验收" }
        root.addView(status)
        root.addView(Button(this).apply {
            text = "测试系统下载"
            setOnClickListener {
                DownloadNotificationAccess.run(this@DownloadHarnessActivity) {
                    val id = DownloadStore.enqueue(this@DownloadHarnessActivity, "http://127.0.0.1:19228/file.bin",
                        fileNameOverride = "LearnGraph-download-test.bin", mimeType = "application/octet-stream")
                    check(id.startsWith("system:")) { "Public URL did not use DownloadManager" }
                    downloadId = id.removePrefix("system:").toLong()
                    status.text = "系统下载已提交"
                    observeDownload(requireNotNull(downloadId))
                }
            }
        })
        root.addView(Button(this).apply {
            text = "清理测试下载"
            setOnClickListener { downloadId?.let { (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).remove(it) } }
        })
        setContentView(root)
    }

    private fun observeDownload(id: Long) = lifecycleScope.launch(Dispatchers.IO) {
        val result = JSONObject().put("id", id)
        val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
        try {
            var complete = false
            repeat(200) {
                if (complete) return@repeat
                manager.query(DownloadManager.Query().setFilterById(id)).use { cursor ->
                    if (cursor.moveToFirst()) {
                        val state = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                        if (state == DownloadManager.STATUS_FAILED) error("System download failed: ${cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON))}")
                        complete = state == DownloadManager.STATUS_SUCCESSFUL
                    }
                }
                if (!complete) delay(200)
            }
            check(complete) { "System download timed out" }
            val bytes = android.os.ParcelFileDescriptor.AutoCloseInputStream(manager.openDownloadedFile(id)).use { it.readBytes() }
            result.put("bytes", bytes.size).put("sha256", MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }).put("passed", true)
            withContext(Dispatchers.Main) { status.text = "系统下载完成" }
        } catch (error: Exception) { result.put("passed", false).put("error", error.toString()) }
        File(requireNotNull(getExternalFilesDir("stability-tests")), "system-download.json").writeText(result.toString(2))
    }

    override fun onResume() { super.onResume(); PermissionGate.activate(this) }
    override fun onDestroy() { PermissionGate.release(this); super.onDestroy() }
}
