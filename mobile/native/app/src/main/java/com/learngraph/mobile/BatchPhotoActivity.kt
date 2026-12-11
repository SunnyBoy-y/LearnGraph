package com.learngraph.mobile

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.graphics.drawable.RippleDrawable
import android.graphics.drawable.StateListDrawable
import android.os.Bundle
import android.util.Size
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.camera.core.CameraSelector
import androidx.camera.core.Camera
import androidx.camera.core.CameraControl
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnAttach
import androidx.appcompat.widget.TooltipCompat
import com.learngraph.mobile.util.PhotoPolicy
import java.io.File
import java.util.UUID
import java.util.Locale
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import com.google.common.util.concurrent.ListenableFuture

/** Keep only file references and small thumbnails while the camera stays open. */
class BatchPhotoActivity : ComponentActivity() {
    companion object {
        const val EXTRA_SESSION = "photo_session"
        const val EXTRA_FILES = "photo_files"
        const val EXTRA_LIMIT = "photo_limit"
    }

    private val cameraExecutor = Executors.newSingleThreadExecutor()
    private val names = mutableListOf<String>()
    private val thumbnails = mutableMapOf<String, Bitmap>()
    private lateinit var directory: File
    private lateinit var preview: PreviewView
    private lateinit var countLabel: TextView
    private lateinit var strip: LinearLayout
    private lateinit var shutter: ImageButton
    private lateinit var done: Button
    private lateinit var flip: ImageButton
    private lateinit var thumbnailScroll: HorizontalScrollView
    private lateinit var zoomControls: LinearLayout
    private lateinit var zoomLabel: TextView
    private lateinit var zoomSlider: SeekBar
    private lateinit var zoomReset: Button
    private val backgroundColor = Color.rgb(18, 20, 26)
    private val panelColor = Color.rgb(38, 42, 51)
    private var imageCapture: ImageCapture? = null
    private var provider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var requestedZoomRatio = 1f
    private var zoomOperation: ListenableFuture<Void>? = null
    private var zoomRequest = 0
    private var cameraBinding = 0
    private var cameraFacing = CameraSelector.LENS_FACING_BACK
    private var capturing = false
    private var returning = false
    private var limit = PhotoPolicy.MAX_PHOTOS

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val session = intent.getStringExtra(EXTRA_SESSION).orEmpty()
        if (!session.matches(Regex("[a-f0-9-]{36}")) ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
        ) {
            finish()
            return
        }
        directory = File(cacheDir, "photos/$session").apply { mkdirs() }
        limit = intent.getIntExtra(EXTRA_LIMIT, PhotoPolicy.MAX_PHOTOS).coerceIn(1, PhotoPolicy.MAX_PHOTOS)
        names.addAll(PhotoPolicy.selectedFiles(directory, savedInstanceState?.getStringArrayList(EXTRA_FILES).orEmpty()).take(limit).map { it.name })
        buildUi()
        names.toList().forEach { loadThumbnail(it) }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = cancelCapture()
        })
        startCamera()
    }

    private fun icon(resource: Int, label: String, action: () -> Unit) = ImageButton(this).apply {
        setImageResource(resource)
        setColorFilter(Color.WHITE)
        scaleType = ImageView.ScaleType.CENTER_INSIDE
        backgroundTintList = null
        setPadding(dp(11), dp(11), dp(11), dp(11))
        background = RippleDrawable(ColorStateList.valueOf(0x30FFFFFF), shape(panelColor, 24f), shape(Color.WHITE, 24f))
        contentDescription = label
        TooltipCompat.setTooltipText(this, label)
        setOnClickListener { action() }
    }

    private fun shape(color: Int, radius: Float, stroke: Int = Color.TRANSPARENT, width: Int = 0) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
        if (width > 0) setStroke(width, stroke)
    }

    private fun shutterDrawable(fill: Int): Drawable {
        val ring = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.TRANSPARENT)
            setStroke(dp(3), Color.WHITE)
        }
        val center = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(fill) }
        return LayerDrawable(arrayOf(ring, center)).apply { setLayerInset(1, dp(8), dp(8), dp(8), dp(8)) }
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(backgroundColor)
        }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        val toolbar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), 0, dp(16), 0)
        }
        toolbar.addView(icon(R.drawable.lg_camera_close, "取消拍照", ::cancelCapture), LinearLayout.LayoutParams(dp(48), dp(48)))
        toolbar.addView(TextView(this).apply {
            text = if (limit > 1) "连续拍照" else "拍摄照片"
            textSize = 16f
            letterSpacing = 0f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(Color.WHITE)
            setPadding(dp(12), 0, 0, 0)
            gravity = Gravity.CENTER_VERTICAL
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        countLabel = TextView(this).apply {
            textSize = 12f
            letterSpacing = 0f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(0xFFDCE1EC.toInt())
            background = shape(panelColor, 16f)
            gravity = Gravity.CENTER
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        toolbar.addView(countLabel, LinearLayout.LayoutParams(dp(108), dp(30)))
        root.addView(toolbar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))
        preview = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            keepScreenOn = true
            contentDescription = "相机取景"
            setBackgroundColor(Color.BLACK)
        }
        val viewfinder = FrameLayout(this).apply {
            addView(preview, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        buildZoomControls(viewfinder)
        root.addView(viewfinder, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        strip = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(20), dp(12), dp(12), dp(4))
            clipChildren = false
            clipToPadding = false
        }
        thumbnailScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            isFillViewport = true
            clipToPadding = false
            addView(strip)
        }
        root.addView(thumbnailScroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(96)))
        val controls = FrameLayout(this)
        flip = icon(R.drawable.lg_camera_switch, "切换摄像头") {
            cameraFacing = if (cameraFacing == CameraSelector.LENS_FACING_BACK) CameraSelector.LENS_FACING_FRONT else CameraSelector.LENS_FACING_BACK
            startCamera()
        }
        controls.addView(flip, FrameLayout.LayoutParams(dp(48), dp(48), Gravity.START or Gravity.CENTER_VERTICAL).apply { leftMargin = dp(24) })
        shutter = ImageButton(this).apply {
            contentDescription = "拍照"
            backgroundTintList = null
            background = StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_pressed), shutterDrawable(0xFFDCE5FF.toInt()))
                addState(intArrayOf(), shutterDrawable(Color.WHITE))
            }
            setOnClickListener { capture() }
            setOnTouchListener { view, event ->
                val scale = if (event.actionMasked == MotionEvent.ACTION_DOWN) 0.94f else 1f
                if (event.actionMasked in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL))
                    view.animate().scaleX(scale).scaleY(scale).setDuration(100).start()
                false
            }
            TooltipCompat.setTooltipText(this, "拍照")
        }
        controls.addView(shutter, FrameLayout.LayoutParams(dp(82), dp(82), Gravity.CENTER))
        done = Button(this).apply {
            textSize = 14f
            letterSpacing = 0f
            isAllCaps = false
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            minWidth = 0
            minimumWidth = 0
            minHeight = 0
            minimumHeight = 0
            setPadding(dp(8), 0, dp(8), 0)
            background = StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_enabled, android.R.attr.state_pressed), shape(0xFFBDCCFF.toInt(), 24f))
                addState(intArrayOf(android.R.attr.state_enabled), shape(0xFF9DB4FF.toInt(), 24f))
                addState(intArrayOf(), shape(panelColor, 24f))
            }
            setTextColor(ColorStateList(arrayOf(intArrayOf(android.R.attr.state_enabled), intArrayOf()), intArrayOf(0xFF16255C.toInt(), 0xFF7C8290.toInt())))
            stateListAnimator = null
            backgroundTintList = null
            setOnClickListener { finishCapture() }
        }
        controls.addView(done, FrameLayout.LayoutParams(dp(90), dp(48), Gravity.END or Gravity.CENTER_VERTICAL).apply { rightMargin = dp(20) })
        root.addView(controls, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(112)))
        setContentView(root)
        root.doOnAttach { view ->
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
        }
        ViewCompat.requestApplyInsets(root)
        updateControls()
    }

    private fun buildZoomControls(viewfinder: FrameLayout) {
        zoomControls = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = shape(0xCC12141A.toInt(), 24f)
            setPadding(dp(8), 0, dp(4), 0)
            visibility = View.GONE
        }
        zoomLabel = TextView(this).apply {
            textSize = 13f
            letterSpacing = 0f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }
        zoomControls.addView(zoomLabel, LinearLayout.LayoutParams(dp(56), dp(48)))
        zoomSlider = SeekBar(this).apply {
            max = 1000
            contentDescription = "相机变焦"
            thumbTintList = ColorStateList.valueOf(Color.WHITE)
            progressTintList = ColorStateList.valueOf(0xFF9DB4FF.toInt())
            progressBackgroundTintList = ColorStateList.valueOf(0x667B8393)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(bar: SeekBar, progress: Int, fromUser: Boolean) {
                    val active = camera ?: return
                    if (fromUser && zoomEnabled()) {
                        applyZoom(active) { active.cameraControl.setLinearZoom(progress / 1000f) }
                    }
                }
                override fun onStartTrackingTouch(bar: SeekBar) = Unit
                override fun onStopTrackingTouch(bar: SeekBar) = Unit
            })
        }
        zoomControls.addView(zoomSlider, LinearLayout.LayoutParams(0, dp(48), 1f))
        zoomReset = Button(this).apply {
            text = "1×"
            textSize = 13f
            letterSpacing = 0f
            isAllCaps = false
            minWidth = 0
            minimumWidth = 0
            minHeight = 0
            minimumHeight = 0
            setPadding(0, 0, 0, 0)
            setTextColor(0xFFBDD0FF.toInt())
            backgroundTintList = null
            stateListAnimator = null
            background = RippleDrawable(ColorStateList.valueOf(0x30FFFFFF), null, shape(Color.WHITE, 24f))
            contentDescription = "恢复 1 倍"
            TooltipCompat.setTooltipText(this, "恢复 1 倍")
            setOnClickListener { setZoomRatio(1f) }
        }
        zoomControls.addView(zoomReset, LinearLayout.LayoutParams(dp(48), dp(48)))
        viewfinder.addView(zoomControls, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48), Gravity.BOTTOM).apply {
            leftMargin = dp(24)
            rightMargin = dp(24)
            bottomMargin = dp(16)
        })
        val gestures = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector) = zoomEnabled()
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (!zoomEnabled()) return false
                setZoomRatio(requestedZoomRatio * detector.scaleFactor)
                return true
            }
        })
        preview.setOnTouchListener { view, event ->
            gestures.onTouchEvent(event)
            if (event.actionMasked == MotionEvent.ACTION_UP && !gestures.isInProgress) view.performClick()
            true
        }
    }

    private fun zoomEnabled(): Boolean {
        val state = camera?.cameraInfo?.zoomState?.value ?: return false
        return state.maxZoomRatio > state.minZoomRatio && !capturing && !returning
    }

    private fun updateZoomControls() {
        val state = camera?.cameraInfo?.zoomState?.value
        val supported = state != null && state.maxZoomRatio > state.minZoomRatio
        zoomControls.visibility = if (supported) View.VISIBLE else View.GONE
        val enabled = zoomEnabled()
        zoomSlider.isEnabled = enabled
        zoomReset.isEnabled = enabled
        zoomControls.alpha = if (enabled) 1f else 0.45f
        if (state != null) {
            requestedZoomRatio = state.zoomRatio
            zoomLabel.text = String.format(Locale.US, "%.1f×", state.zoomRatio)
            zoomLabel.contentDescription = String.format(Locale.CHINA, "变焦 %.1f 倍", state.zoomRatio)
            if (!zoomSlider.isPressed) zoomSlider.progress = (state.linearZoom * zoomSlider.max).toInt()
        }
    }

    private fun setZoomRatio(ratio: Float) {
        val active = camera ?: return
        val state = active.cameraInfo.zoomState.value ?: return
        if (capturing || returning || !ratio.isFinite()) return
        requestedZoomRatio = ratio.coerceIn(state.minZoomRatio, state.maxZoomRatio)
        applyZoom(active) { active.cameraControl.setZoomRatio(requestedZoomRatio) }
    }

    private fun applyZoom(active: Camera, change: () -> ListenableFuture<Void>) {
        val request = ++zoomRequest
        try {
            val future = change()
            zoomOperation = future
            updateControls()
            future.addListener({
                if (request != zoomRequest || active !== camera || isDestroyed || isFinishing) return@addListener
                try {
                    future.get()
                    updateControls()
                } catch (error: Exception) {
                    onZoomError(error)
                }
            }, ContextCompat.getMainExecutor(this))
        } catch (error: Exception) {
            onZoomError(error)
        }
    }

    private fun onZoomError(error: Exception) {
        val cause = if (error is ExecutionException) error.cause else error
        updateControls()
        if (cause is CameraControl.OperationCanceledException || cause is CancellationException) return
        android.util.Log.w("LGPhotoCapture", "Camera zoom failed", error)
        Toast.makeText(this, "变焦暂时不可用，请重试", Toast.LENGTH_SHORT).show()
    }

    private fun updateControls() {
        for (index in 0 until strip.childCount) {
            val tile = strip.getChildAt(index) as? ViewGroup ?: continue
            tile.getChildAt(0).contentDescription = "已拍照片 ${index + 1}"
            tile.getChildAt(1).contentDescription = "删除照片 ${index + 1}"
            tile.getChildAt(1).isEnabled = !capturing && !returning
            (tile.getChildAt(2) as? TextView)?.text = "${index + 1}"
            tile.getChildAt(0).foreground = shape(Color.TRANSPARENT, 6f,
                if (index == strip.childCount - 1) Color.WHITE else 0x667B8393, dp(if (index == strip.childCount - 1) 2 else 1))
        }
        countLabel.text = "已拍 ${names.size} / $limit"
        strip.alpha = if (names.isEmpty()) 0f else 1f
        shutter.isEnabled = !capturing && !returning && imageCapture != null && names.size < limit && zoomOperation?.isDone != false
        shutter.alpha = if (shutter.isEnabled) 1f else 0.35f
        done.text = "完成 (${names.size})"
        done.isEnabled = !capturing && !returning && names.isNotEmpty()
        flip.isEnabled = !capturing && !returning && camera != null
        updateZoomControls()
    }

    private fun startCamera() {
        val binding = ++cameraBinding
        ++zoomRequest
        camera?.cameraInfo?.zoomState?.removeObservers(this)
        camera = null
        zoomOperation = null
        requestedZoomRatio = 1f
        imageCapture = null
        updateControls()
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (binding != cameraBinding || isDestroyed || isFinishing) return@addListener
            try {
                val cameraProvider = future.get()
                provider = cameraProvider
                val selector = CameraSelector.Builder().requireLensFacing(cameraFacing).build()
                if (!cameraProvider.hasCamera(selector)) {
                    cameraFacing = CameraSelector.LENS_FACING_BACK
                    Toast.makeText(this, "没有可用的前置摄像头", Toast.LENGTH_SHORT).show()
                }
                val activeSelector = CameraSelector.Builder().requireLensFacing(cameraFacing).build()
                val cameraPreview = Preview.Builder().build().also { it.setSurfaceProvider(preview.surfaceProvider) }
                val capture = ImageCapture.Builder()
                    .setTargetResolution(Size(1600, 1200))
                    .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
                    .setJpegQuality(85)
                    .build()
                cameraProvider.unbindAll()
                val active = cameraProvider.bindToLifecycle(this, activeSelector, cameraPreview, capture)
                camera = active
                imageCapture = capture
                active.cameraInfo.zoomState.observe(this) { updateZoomControls() }
                setZoomRatio(1f)
                updateControls()
            } catch (error: Exception) {
                android.util.Log.e("LGPhotoCapture", "Camera initialization failed", error)
                Toast.makeText(this, "相机暂时不可用，请重试", Toast.LENGTH_LONG).show()
                finish()
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun capture() {
        val capture = imageCapture ?: return
        if (capturing || returning || names.size >= limit || zoomOperation?.isDone == false) return
        capturing = true
        updateControls()
        capture.targetRotation = preview.display?.rotation ?: 0
        val file = File(directory, "photo-${UUID.randomUUID()}.jpg")
        capture.takePicture(ImageCapture.OutputFileOptions.Builder(file).build(), cameraExecutor,
            object : ImageCapture.OnImageSavedCallback {
                override fun onImageSaved(result: ImageCapture.OutputFileResults) {
                    val thumbnail = thumbnail(file)
                    runOnUiThread {
                        capturing = false
                        if (isDestroyed || isFinishing || returning) {
                            thumbnail?.recycle()
                            file.delete()
                        } else {
                            names.add(file.name)
                            addThumbnail(file.name, thumbnail)
                            updateControls()
                        }
                    }
                }
                override fun onError(exception: ImageCaptureException) {
                    android.util.Log.w("LGPhotoCapture", "Photo capture failed", exception)
                    file.delete()
                    runOnUiThread {
                        capturing = false
                        if (!isDestroyed) {
                            updateControls()
                            Toast.makeText(this@BatchPhotoActivity, "本张照片拍摄失败，可重新拍摄", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            })
    }

    private fun thumbnail(file: File): Bitmap? = try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply {
            inSampleSize = PhotoPolicy.sampleSize(bounds.outWidth, bounds.outHeight, 160)
            inPreferredConfig = Bitmap.Config.RGB_565
        })
    } catch (_: Exception) { null } catch (_: OutOfMemoryError) { null }

    private fun loadThumbnail(name: String) {
        cameraExecutor.execute {
            val bitmap = thumbnail(File(directory, name))
            runOnUiThread {
                if (isDestroyed || !names.contains(name)) bitmap?.recycle() else {
                    addThumbnail(name, bitmap)
                    updateControls()
                }
            }
        }
    }

    private fun addThumbnail(name: String, bitmap: Bitmap?) {
        if (bitmap != null) thumbnails[name] = bitmap
        val tile = FrameLayout(this).apply { clipChildren = false; clipToPadding = false }
        val image = ImageView(this).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = shape(panelColor, 6f)
            clipToOutline = true
            setImageBitmap(bitmap)
            contentDescription = "已拍照片 ${names.indexOf(name) + 1}"
        }
        tile.addView(image, FrameLayout.LayoutParams(dp(60), dp(72)).apply { topMargin = dp(4) })
        val remove = icon(R.drawable.lg_camera_close, "删除照片 ${names.indexOf(name) + 1}") {
            if (capturing) return@icon
            names.remove(name)
            image.setImageDrawable(null)
            strip.removeView(tile)
            thumbnails.remove(name)?.recycle()
            cameraExecutor.execute { File(directory, name).delete() }
            updateControls()
        }.apply {
            setPadding(dp(8), dp(8), dp(8), dp(8))
            background = RippleDrawable(ColorStateList.valueOf(0x40FFFFFF), shape(0xE612141A.toInt(), 16f, 0x667B8393, dp(1)), shape(Color.WHITE, 16f))
        }
        tile.addView(remove, FrameLayout.LayoutParams(dp(32), dp(32), Gravity.TOP or Gravity.END))
        tile.addView(TextView(this).apply {
            textSize = 10f
            letterSpacing = 0f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = shape(0xB312141A.toInt(), 3f)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, FrameLayout.LayoutParams(dp(18), dp(18), Gravity.START or Gravity.BOTTOM).apply { leftMargin = dp(4); bottomMargin = dp(8) })
        strip.addView(tile, LinearLayout.LayoutParams(dp(68), dp(80)).apply { rightMargin = dp(8) })
        tile.alpha = 0f
        tile.translationY = dp(6).toFloat()
        tile.animate().alpha(1f).translationY(0f).setDuration(160).start()
        thumbnailScroll.post { thumbnailScroll.smoothScrollTo(strip.width, 0) }
    }

    private fun cancelCapture() {
        if (capturing || returning) return
        if (names.isEmpty()) { finish(); return }
        AlertDialog.Builder(this).setMessage("放弃这 ${names.size} 张照片？")
            .setNegativeButton("继续拍摄", null)
            .setPositiveButton("放弃") { _, _ -> finish() }.show()
    }

    private fun finishCapture() {
        if (capturing || returning || names.isEmpty()) return
        returning = true
        updateControls()
        setResult(RESULT_OK, Intent().putStringArrayListExtra(EXTRA_FILES, ArrayList(names)))
        finish()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putStringArrayList(EXTRA_FILES, ArrayList(names))
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {
        ++cameraBinding
        ++zoomRequest
        camera?.cameraInfo?.zoomState?.removeObservers(this)
        camera = null
        zoomOperation = null
        provider?.unbindAll()
        imageCapture = null
        if (::strip.isInitialized) strip.removeAllViews()
        thumbnails.values.forEach { it.recycle() }
        thumbnails.clear()
        cameraExecutor.shutdown()
        super.onDestroy()
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
}
