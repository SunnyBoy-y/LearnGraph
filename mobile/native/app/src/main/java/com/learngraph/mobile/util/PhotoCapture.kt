package com.learngraph.mobile.util

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.webkit.ValueCallback
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import com.learngraph.mobile.BatchPhotoActivity
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.ref.WeakReference
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject

/** A batch owns one page callback; JPEGs cross the bridge one at a time. */
object PhotoCapture {
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var owner = WeakReference<FragmentActivity>(null)
    private var view = WeakReference<WebView>(null)
    private var launcher: ActivityResultLauncher<Intent>? = null
    private var active: Capture? = null
    private var delivery: Job? = null
    private var acknowledgement: Pair<String, CompletableDeferred<Unit>>? = null

    private class Capture(
        val id: String,
        val context: Context,
        val directory: File,
        val webView: WeakReference<WebView>,
        val fileCallback: ValueCallback<Array<Uri>>?,
        val limit: Int,
    ) {
        private var fileResultDelivered = false

        fun completeFiles(uris: Array<Uri>?) {
            if (fileResultDelivered) return
            fileResultDelivered = true
            runCatching { fileCallback?.onReceiveValue(uris) }
        }
    }

    fun init(activity: FragmentActivity) {
        if (owner.get() === activity) return
        owner = WeakReference(activity)
        launcher = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            if (owner.get() !== activity) return@registerForActivityResult
            val capture = active ?: return@registerForActivityResult
            val names = if (result.resultCode == Activity.RESULT_OK)
                result.data?.getStringArrayListExtra(BatchPhotoActivity.EXTRA_FILES).orEmpty() else emptyList()
            delivery = scope.launch {
                try {
                    val selected = withContext(Dispatchers.IO) { PhotoPolicy.selectedFiles(capture.directory, names).take(capture.limit) }
                    if (selected.isEmpty()) {
                        capture.completeFiles(null)
                        if (capture.fileCallback == null) cancelWebCallback(capture)
                    } else if (capture.fileCallback != null) {
                        val uris = withContext(Dispatchers.IO) {
                            selected.map { file ->
                                val output = File(capture.directory, "upload-${file.name}")
                                output.writeBytes(encodeJpeg(file))
                                FileProvider.getUriForFile(capture.context, "${capture.context.packageName}.fileprovider", output)
                            }.toTypedArray()
                        }
                        // WebView consumes these files after this callback. Expire them next day.
                        capture.completeFiles(uris)
                    } else {
                        for ((index, file) in selected.withIndex()) {
                            val target = capture.webView.get() ?: break
                            if (view.get() !== target) break
                            val dataUrl = withContext(Dispatchers.IO) {
                                "data:image/jpeg;base64," + Base64.encodeToString(encodeJpeg(file), Base64.NO_WRAP)
                            }
                            val id = "${capture.id}:$index"
                            val ack = CompletableDeferred<Unit>()
                            acknowledgement = id to ack
                            val quotedId = JSONObject.quote(id)
                            val sessionId = JSONObject.quote(capture.id)
                            target.evaluateJavascript("""
                                (function(){
                                  var s=window.__lgNativePhotoSession;
                                  if(!s||s.id!==$sessionId){window.LearnGraphNative.photoDelivered($quotedId);return;}
                                  Promise.resolve().then(function(){return s.callback(${JSONObject.quote(dataUrl)});})
                                    .finally(function(){window.LearnGraphNative.photoDelivered($quotedId);});
                                })();
                            """.trimIndent(), null)
                            withTimeout(90_000) { ack.await() }
                            acknowledgement = null
                            withContext(Dispatchers.IO) { file.delete() }
                        }
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    capture.completeFiles(null)
                    Toast.makeText(capture.context, "照片处理失败，请重新拍摄", Toast.LENGTH_LONG).show()
                } catch (_: OutOfMemoryError) {
                    capture.completeFiles(null)
                    Toast.makeText(capture.context, "可用内存不足，请减少照片数量后重试", Toast.LENGTH_LONG).show()
                } finally {
                    finish(capture)
                }
            }
        }
    }

    fun setWebView(webView: WebView?) { view = WeakReference(webView) }

    fun detach(webView: WebView) {
        if (view.get() === webView) view.clear()
        if (active?.webView?.get() === webView) {
            active?.completeFiles(null)
            delivery?.cancel()
            active?.let { finish(it) }
        }
    }

    fun release(activity: FragmentActivity) {
        if (owner.get() === activity) {
            owner.clear()
            launcher = null
        }
    }

    /** JavascriptInterface invokes this from a bridge thread, not Android's main thread. */
    fun launch(context: Context, fileCallback: ValueCallback<Array<Uri>>? = null, maxPhotos: Int = PhotoPolicy.MAX_PHOTOS) {
        main.post {
            val activity = owner.get()
            val target = view.get()
            if (activity == null || activity.isDestroyed || activity.isFinishing || launcher == null || target == null) {
                fileCallback?.onReceiveValue(null)
                return@post
            }
            if (active != null) {
                fileCallback?.onReceiveValue(null)
                Toast.makeText(context, "正在处理上一批照片", Toast.LENGTH_SHORT).show()
                return@post
            }
            val id = UUID.randomUUID().toString()
            val appContext = context.applicationContext
            val capture = Capture(id, appContext, File(appContext.cacheDir, "photos/$id"), WeakReference(target), fileCallback, maxPhotos.coerceIn(1, PhotoPolicy.MAX_PHOTOS))
            active = capture
            if (fileCallback == null) {
                target.evaluateJavascript("window.__lgNativePhotoSession={id:${JSONObject.quote(id)},callback:window.__lgPhotoCallback};", null)
            }
            PermissionGate.request(Manifest.permission.CAMERA) { result ->
                if (active !== capture) return@request
                if (!result.granted || owner.get() !== activity || activity.isDestroyed) {
                    capture.completeFiles(null)
                    if (fileCallback == null) cancelWebCallback(capture)
                    finish(capture)
                    return@request
                }
                scope.launch(Dispatchers.IO) { runCatching { cleanExpired(appContext) } }
                try {
                    launcher?.launch(Intent(activity, BatchPhotoActivity::class.java)
                        .putExtra(BatchPhotoActivity.EXTRA_SESSION, id)
                        .putExtra(BatchPhotoActivity.EXTRA_LIMIT, capture.limit))
                } catch (_: Exception) {
                    capture.completeFiles(null)
                    if (fileCallback == null) cancelWebCallback(capture)
                    finish(capture)
                }
            }
        }
    }

    fun photoDelivered(id: String) {
        main.post { acknowledgement?.takeIf { it.first == id }?.second?.complete(Unit) }
    }

    private fun cancelWebCallback(capture: Capture) {
        capture.webView.get()?.takeIf { view.get() === it }?.evaluateJavascript(
            "(function(){var s=window.__lgNativePhotoSession;if(s&&s.id===${JSONObject.quote(capture.id)}&&s.callback)s.callback(null);})();", null,
        )
    }

    private fun finish(capture: Capture) {
        if (active !== capture) return
        active = null
        delivery = null
        acknowledgement?.second?.cancel()
        acknowledgement = null
        capture.webView.get()?.takeIf { view.get() === it }?.evaluateJavascript(
            "(function(){var s=window.__lgNativePhotoSession;if(s&&s.id===${JSONObject.quote(capture.id)}){if(window.__lgPhotoCallback===s.callback)delete window.__lgPhotoCallback;delete window.__lgNativePhotoSession;}})();", null,
        )
        scope.launch(Dispatchers.IO) {
            if (capture.fileCallback == null) capture.directory.deleteRecursively()
            else capture.directory.listFiles()?.filter { !it.name.startsWith("upload-") }?.forEach { it.delete() }
        }
    }

    private fun cleanExpired(context: Context) {
        val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
        File(context.cacheDir, "photos").listFiles()?.filter { it.lastModified() < cutoff }?.forEach { it.deleteRecursively() }
    }

    internal fun encodeJpeg(file: File): ByteArray {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        var bitmap: Bitmap? = null
        try {
            bitmap = BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply {
                inSampleSize = PhotoPolicy.sampleSize(bounds.outWidth, bounds.outHeight)
            }) ?: error("Invalid photo")
            val orientation = runCatching { ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL) }
                .getOrDefault(ExifInterface.ORIENTATION_NORMAL)
            val matrix = Matrix().apply {
                when (orientation) {
                    ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
                    ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
                    ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
                    ExifInterface.ORIENTATION_TRANSPOSE -> { setRotate(90f); postScale(-1f, 1f) }
                    ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
                    ExifInterface.ORIENTATION_TRANSVERSE -> { setRotate(270f); postScale(-1f, 1f) }
                    ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(270f)
                }
            }
            if (!matrix.isIdentity) {
                val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
                if (rotated !== bitmap) bitmap.recycle()
                bitmap = rotated
            }
            var quality = 85
            while (true) {
                val bytes = ByteArrayOutputStream().use { output ->
                    check(bitmap!!.compress(Bitmap.CompressFormat.JPEG, quality, output))
                    output.toByteArray()
                }
                if (bytes.size <= PhotoPolicy.MAX_JPEG_BYTES) return bytes
                if (quality > 45) { quality -= 20; continue }
                val current = bitmap!!
                check(maxOf(current.width, current.height) > 128) { "Photo exceeds size limit" }
                bitmap = Bitmap.createScaledBitmap(current, maxOf(1, current.width / 2), maxOf(1, current.height / 2), true)
                if (bitmap !== current) current.recycle()
                quality = 85
            }
        } finally {
            bitmap?.recycle()
        }
    }
}
