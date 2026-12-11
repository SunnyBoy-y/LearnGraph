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
import android.net.Uri
import android.graphics.PointF
import android.util.Size
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.GestureDetector
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.Camera
import androidx.camera.core.CameraControl
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.FocusMeteringResult
import androidx.camera.core.TorchState
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnAttach
import androidx.appcompat.widget.TooltipCompat
import com.learngraph.mobile.util.PhotoPolicy
import com.learngraph.mobile.util.PhotoCapture
import com.learngraph.mobile.util.PhotoImportPolicy
import java.io.File
import java.util.UUID
import java.util.Locale
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import android.os.CancellationSignal
import kotlin.math.abs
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
    private lateinit var gallery: ImageButton
    private lateinit var torch: ImageButton
    private lateinit var viewfinder: FrameLayout
    private lateinit var focusIndicator: View
    private lateinit var thumbnailScroll: HorizontalScrollView
    private lateinit var zoomControls: LinearLayout
    private lateinit var zoomLabel: TextView
    private lateinit var zoomDial: ZoomDialView
    private lateinit var zoomReset: Button
    private lateinit var zoomWide: Button
    private lateinit var zoomTele: Button
    private val backgroundColor = Color.rgb(18, 20, 26)
    private val panelColor = Color.rgb(38, 42, 51)
    private var imageCapture: ImageCapture? = null
    private var cameraPreview: Preview? = null
    private var provider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var requestedZoomRatio = 1f
    private var zoomOperation: ListenableFuture<Void>? = null
    private var focusOperation: ListenableFuture<FocusMeteringResult>? = null
    private var torchOperation: ListenableFuture<Void>? = null
    private var focusRequest = 0
    private var torchRequest = 0
    private var zoomRequest = 0
    private var cameraBinding = 0
    private var cameraFacing = CameraSelector.LENS_FACING_BACK
    private var capturing = false
    private var returning = false
    private var importing = false
    private var pickingImages = false
    private val importCancellation = AtomicReference<CancellationSignal?>(null)
    private var limit = PhotoPolicy.MAX_PHOTOS
    private val singlePhotoPicker = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        pickingImages = false
        importPhotos(listOfNotNull(uri))
    }
    private val multiplePhotoPicker = registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(PhotoPolicy.MAX_PHOTOS)) { uris ->
        pickingImages = false
        importPhotos(uris)
    }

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
            setPadding(dp(8), 0, dp(8), 0)
        }
        toolbar.addView(icon(R.drawable.lg_camera_close, "取消拍照", ::cancelCapture), LinearLayout.LayoutParams(dp(48), dp(48)))
        toolbar.addView(TextView(this).apply {
            text = if (limit > 1) "连续拍照" else "拍摄照片"
            textSize = 15f
            letterSpacing = 0f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(Color.WHITE)
            setPadding(dp(8), 0, 0, 0)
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
        toolbar.addView(countLabel, LinearLayout.LayoutParams(dp(84), dp(30)))
        torch = icon(R.drawable.lg_camera_torch, "打开手电筒", ::toggleTorch)
        toolbar.addView(torch, LinearLayout.LayoutParams(dp(48), dp(48)).apply { leftMargin = dp(4) })
        flip = icon(R.drawable.lg_camera_switch, "切换摄像头") {
            cameraFacing = if (cameraFacing == CameraSelector.LENS_FACING_BACK) CameraSelector.LENS_FACING_FRONT else CameraSelector.LENS_FACING_BACK
            startCamera()
        }
        toolbar.addView(flip, LinearLayout.LayoutParams(dp(48), dp(48)))
        root.addView(toolbar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))
        preview = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            keepScreenOn = true
            contentDescription = "相机取景"
            setBackgroundColor(Color.BLACK)
        }
        viewfinder = FrameLayout(this).apply {
            addView(preview, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        focusIndicator = View(this).apply {
            visibility = View.INVISIBLE
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }
        viewfinder.addView(focusIndicator, FrameLayout.LayoutParams(dp(64), dp(64)))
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
        gallery = icon(R.drawable.lg_camera_gallery, "从相册选择照片", ::openGallery).apply {
            background = shape(panelColor, 8f, 0x667B8393, dp(1))
            clipToOutline = true
        }
        controls.addView(gallery, FrameLayout.LayoutParams(dp(52), dp(52), Gravity.START or Gravity.CENTER_VERTICAL).apply { leftMargin = dp(24) })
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
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(Color.TRANSPARENT, 0xD912141A.toInt()))
            visibility = View.GONE
        }
        val presets = LinearLayout(this).apply { gravity = Gravity.CENTER }
        fun preset(text: String, label: String, action: () -> Unit) = Button(this).apply {
            this.text = text
            textSize = 13f
            letterSpacing = 0f
            isAllCaps = false
            minWidth = 0; minimumWidth = 0; minHeight = 0; minimumHeight = 0
            setPadding(0, 0, 0, 0)
            contentDescription = label
            stateListAnimator = null
            backgroundTintList = null
            background = RippleDrawable(ColorStateList.valueOf(0x30FFFFFF), StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_selected), shape(0xCC282B31.toInt(), 24f))
                addState(intArrayOf(), shape(0x8012141A.toInt(), 24f))
            }, shape(Color.WHITE, 24f))
            setTextColor(ColorStateList(arrayOf(intArrayOf(android.R.attr.state_selected), intArrayOf()),
                intArrayOf(0xFFFFD866.toInt(), Color.WHITE)))
            TooltipCompat.setTooltipText(this, label)
            setOnClickListener { action() }
        }
        zoomWide = preset("0.6×", "广角倍率") { camera?.cameraInfo?.zoomState?.value?.let { setZoomRatio(it.minZoomRatio) } }
        zoomReset = preset("1×", "恢复 1 倍") { setZoomRatio(1f) }
        zoomTele = preset("2×", "切换到 2 倍") { setZoomRatio(2f) }
        for (button in listOf(zoomWide, zoomReset, zoomTele)) {
            presets.addView(button, LinearLayout.LayoutParams(dp(56), dp(48)).apply { leftMargin = dp(6); rightMargin = dp(6) })
        }
        zoomControls.addView(presets, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48)))
        val dialArea = FrameLayout(this)
        zoomDial = ZoomDialView(this).apply { onRatioChanged = ::setZoomRatio }
        dialArea.addView(zoomDial, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        zoomLabel = TextView(this).apply {
            textSize = 14f
            letterSpacing = 0f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(0xFFFFD866.toInt())
            gravity = Gravity.CENTER
        }
        dialArea.addView(zoomLabel, FrameLayout.LayoutParams(dp(72), dp(26), Gravity.TOP or Gravity.CENTER_HORIZONTAL))
        zoomControls.addView(dialArea, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(88)))
        viewfinder.addView(zoomControls, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(136), Gravity.BOTTOM).apply {
            bottomMargin = dp(8)
        })
        val gestures = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector) = zoomEnabled()
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (!zoomEnabled()) return false
                setZoomRatio(requestedZoomRatio * detector.scaleFactor)
                return true
            }
        })
        var tapPoint: PointF? = null
        preview.setOnClickListener {
            val point = tapPoint ?: PointF(preview.width / 2f, preview.height / 2f)
            tapPoint = null
            focusAt(point.x, point.y)
        }
        val taps = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(event: MotionEvent) = true
            override fun onSingleTapUp(event: MotionEvent): Boolean {
                tapPoint = PointF(event.x, event.y)
                preview.performClick()
                return true
            }
        })
        preview.setOnTouchListener { view, event ->
            gestures.onTouchEvent(event)
            taps.onTouchEvent(event)
            true
        }
    }

    private fun zoomEnabled(): Boolean {
        val state = camera?.cameraInfo?.zoomState?.value ?: return false
        return state.maxZoomRatio > state.minZoomRatio && !capturing && !returning && !importing && !pickingImages
    }

    private fun focusAt(x: Float, y: Float) {
        val active = camera ?: return
        if (capturing || returning || importing || pickingImages || preview.width == 0 || preview.height == 0) return
        val point = preview.meteringPointFactory.createPoint(x, y)
        val action = FocusMeteringAction.Builder(point, FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE)
            .setAutoCancelDuration(8, TimeUnit.SECONDS).build()
        if (!active.cameraInfo.isFocusMeteringSupported(action)) {
            Toast.makeText(this, "当前镜头不支持点按对焦", Toast.LENGTH_SHORT).show()
            return
        }
        val request = ++focusRequest
        focusIndicator.animate().cancel()
        focusIndicator.translationX = (x - dp(32)).coerceIn(0f, (viewfinder.width - dp(64)).coerceAtLeast(0).toFloat())
        focusIndicator.translationY = (y - dp(32)).coerceIn(0f, (viewfinder.height - dp(64)).coerceAtLeast(0).toFloat())
        focusIndicator.background = shape(Color.TRANSPARENT, 6f, 0xFFFFD866.toInt(), dp(2))
        focusIndicator.contentDescription = "正在对焦"
        focusIndicator.visibility = View.VISIBLE
        focusIndicator.alpha = 1f
        focusIndicator.scaleX = 1.15f; focusIndicator.scaleY = 1.15f
        focusIndicator.animate().scaleX(1f).scaleY(1f).setDuration(160).start()
        try {
            val future = active.cameraControl.startFocusAndMetering(action)
            focusOperation = future
            future.addListener({
                if (request != focusRequest || camera !== active || isDestroyed || isFinishing) return@addListener
                val focused = runCatching { future.get().isFocusSuccessful }.getOrDefault(false)
                focusIndicator.contentDescription = if (focused) "对焦完成" else "未能合焦"
                focusIndicator.background = shape(Color.TRANSPARENT, 6f, if (focused) 0xFFFFD866.toInt() else Color.WHITE, dp(2))
                focusIndicator.postDelayed({
                    if (request == focusRequest && !isDestroyed) focusIndicator.animate().alpha(0f).setDuration(250).start()
                }, 1600)
            }, ContextCompat.getMainExecutor(this))
        } catch (error: Exception) {
            focusIndicator.visibility = View.INVISIBLE
            android.util.Log.w("LGPhotoCapture", "Tap focus failed", error)
        }
    }

    private fun updateTorchControls() {
        val active = camera
        val supported = active?.cameraInfo?.hasFlashUnit() == true
        val on = active?.cameraInfo?.torchState?.value == TorchState.ON
        torch.isEnabled = supported && !capturing && !returning && !importing && !pickingImages && torchOperation?.isDone != false
        torch.alpha = if (torch.isEnabled) 1f else 0.35f
        torch.setColorFilter(if (on) 0xFFFFD866.toInt() else Color.WHITE)
        torch.contentDescription = if (!supported) "当前镜头不支持手电筒" else if (on) "关闭手电筒" else "打开手电筒"
        TooltipCompat.setTooltipText(torch, torch.contentDescription)
        torch.isSelected = on
    }

    private fun toggleTorch() {
        val active = camera ?: return
        if (!torch.isEnabled) return
        val request = ++torchRequest
        val future = active.cameraControl.enableTorch(active.cameraInfo.torchState.value != TorchState.ON)
        torchOperation = future
        updateControls()
        future.addListener({
            if (request != torchRequest || camera !== active || isDestroyed || isFinishing) return@addListener
            runCatching { future.get() }.onFailure {
                android.util.Log.w("LGPhotoCapture", "Torch toggle failed", it)
                Toast.makeText(this, "手电筒暂时不可用", Toast.LENGTH_SHORT).show()
            }
            updateControls()
        }, ContextCompat.getMainExecutor(this))
    }

    private fun openGallery() {
        if (!gallery.isEnabled) return
        camera?.cameraControl?.enableTorch(false)
        pickingImages = true
        updateControls()
        val request = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
        try {
            if (limit - names.size == 1) singlePhotoPicker.launch(request) else multiplePhotoPicker.launch(request)
        } catch (error: Exception) {
            pickingImages = false
            updateControls()
            Toast.makeText(this, "无法打开相册，请重试", Toast.LENGTH_SHORT).show()
        }
    }

    private fun importPhotos(uris: List<Uri>) {
        if (isDestroyed || isFinishing || returning) return
        val remaining = limit - names.size
        val selection = uris.distinct().take(remaining)
        if (uris.size > remaining) Toast.makeText(this, "本次最多还能添加 $remaining 张照片", Toast.LENGTH_SHORT).show()
        if (selection.isEmpty()) { updateControls(); return }
        importing = true
        updateControls()
        val resolver = applicationContext.contentResolver
        val cancellation = CancellationSignal()
        importCancellation.set(cancellation)
        cameraExecutor.execute {
            val imported = mutableListOf<Pair<File, Bitmap?>>()
            var failures = 0
            for (uri in selection) {
                if (Thread.currentThread().isInterrupted || cancellation.isCanceled) break
                val source = File(directory, "import-${UUID.randomUUID()}.tmp")
                val output = File(directory, "photo-${UUID.randomUUID()}.jpg")
                try {
                    require(uri.scheme == "content") { "Invalid gallery URI" }
                    resolver.openAssetFileDescriptor(uri, "r", cancellation)?.use { descriptor ->
                        descriptor.createInputStream().use { input -> source.outputStream().use { PhotoImportPolicy.copy(input, it) } }
                    } ?: error("Photo is unavailable")
                    output.writeBytes(PhotoCapture.encodeJpeg(source))
                    imported.add(output to thumbnail(output))
                } catch (error: Exception) {
                    failures++
                    output.delete()
                    android.util.Log.w("LGPhotoCapture", "Gallery import failed", error)
                } catch (_: OutOfMemoryError) {
                    failures++
                    output.delete()
                } finally { source.delete() }
            }
            importCancellation.compareAndSet(cancellation, null)
            runOnUiThread {
                importing = false
                if (isDestroyed || isFinishing || returning) {
                    imported.forEach { (file, bitmap) -> bitmap?.recycle(); file.delete() }
                    return@runOnUiThread
                }
                imported.forEach { (file, bitmap) -> names.add(file.name); addThumbnail(file.name, bitmap) }
                updateControls()
                if (failures > 0) Toast.makeText(this, "$failures 张图片无法导入，可能已不可用、格式不支持或文件过大", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun updateZoomControls() {
        val state = camera?.cameraInfo?.zoomState?.value
        val supported = state != null && state.maxZoomRatio > state.minZoomRatio
        zoomControls.visibility = if (supported) View.VISIBLE else View.GONE
        val enabled = zoomEnabled()
        zoomDial.isEnabled = enabled
        zoomReset.isEnabled = enabled
        zoomWide.isEnabled = enabled
        zoomTele.isEnabled = enabled
        zoomControls.alpha = if (enabled) 1f else 0.45f
        if (state != null) {
            requestedZoomRatio = state.zoomRatio
            zoomLabel.text = String.format(Locale.US, "%.1f×", state.zoomRatio)
            zoomLabel.contentDescription = String.format(Locale.CHINA, "变焦 %.1f 倍", state.zoomRatio)
            zoomDial.setZoom(state.minZoomRatio, state.maxZoomRatio, state.zoomRatio)
            zoomWide.visibility = if (state.minZoomRatio < 1f) View.VISIBLE else View.GONE
            zoomWide.text = String.format(Locale.US, "%.1f×", state.minZoomRatio)
            zoomTele.visibility = if (state.maxZoomRatio >= 2f && state.minZoomRatio <= 2f) View.VISIBLE else View.GONE
            zoomWide.isSelected = abs(state.zoomRatio - state.minZoomRatio) < 0.025f
            zoomReset.isSelected = abs(state.zoomRatio - 1f) < 0.025f
            zoomTele.isSelected = abs(state.zoomRatio - 2f) < 0.025f
        }
    }

    private fun setZoomRatio(ratio: Float) {
        val active = camera ?: return
        val state = active.cameraInfo.zoomState.value ?: return
        if (capturing || returning || importing || pickingImages || !ratio.isFinite()) return
        requestedZoomRatio = ratio.coerceIn(state.minZoomRatio, state.maxZoomRatio)
        applyZoom(active) { active.cameraControl.setZoomRatio(requestedZoomRatio) }
    }

    private fun applyZoom(active: Camera, change: () -> ListenableFuture<Void>) {
        val request = ++zoomRequest
        try {
            val future = change()
            zoomOperation = future
            updateShutter()
            future.addListener({
                if (request != zoomRequest || active !== camera || isDestroyed || isFinishing) return@addListener
                try {
                    future.get()
                    updateShutter()
                    updateZoomControls()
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
        updateShutter()
        updateZoomControls()
        if (cause is CameraControl.OperationCanceledException || cause is CancellationException) return
        android.util.Log.w("LGPhotoCapture", "Camera zoom failed", error)
        Toast.makeText(this, "变焦暂时不可用，请重试", Toast.LENGTH_SHORT).show()
    }

    private fun updateControls() {
        for (index in 0 until strip.childCount) {
            val tile = strip.getChildAt(index) as? ViewGroup ?: continue
            tile.getChildAt(0).contentDescription = "已拍照片 ${index + 1}"
            tile.getChildAt(1).contentDescription = "删除照片 ${index + 1}"
            tile.getChildAt(1).isEnabled = !capturing && !returning && !importing && !pickingImages
            (tile.getChildAt(2) as? TextView)?.text = "${index + 1}"
            tile.getChildAt(0).foreground = shape(Color.TRANSPARENT, 6f,
                if (index == strip.childCount - 1) Color.WHITE else 0x667B8393, dp(if (index == strip.childCount - 1) 2 else 1))
        }
        countLabel.text = if (importing) "正在导入…" else "已拍 ${names.size} / $limit"
        strip.alpha = if (names.isEmpty()) 0f else 1f
        updateShutter()
        done.text = "完成 (${names.size})"
        done.isEnabled = !capturing && !returning && !importing && !pickingImages && names.isNotEmpty()
        flip.isEnabled = !capturing && !returning && !importing && !pickingImages && camera != null
        gallery.isEnabled = !capturing && !returning && !importing && !pickingImages && names.size < limit
        gallery.alpha = if (gallery.isEnabled) 1f else 0.35f
        val latest = names.lastOrNull()?.let { thumbnails[it] }
        if (latest != null) {
            gallery.clearColorFilter()
            gallery.setImageBitmap(latest)
            gallery.scaleType = ImageView.ScaleType.CENTER_CROP
            gallery.setPadding(0, 0, 0, 0)
        } else {
            gallery.setImageResource(R.drawable.lg_camera_gallery)
            gallery.setColorFilter(Color.WHITE)
            gallery.scaleType = ImageView.ScaleType.CENTER_INSIDE
            gallery.setPadding(dp(11), dp(11), dp(11), dp(11))
        }
        updateTorchControls()
        updateZoomControls()
    }

    private fun updateShutter() {
        shutter.isEnabled = !capturing && !returning && !importing && !pickingImages && imageCapture != null && names.size < limit && zoomOperation?.isDone != false && torchOperation?.isDone != false
        shutter.alpha = if (shutter.isEnabled) 1f else 0.35f
    }

    private fun startCamera() {
        val binding = ++cameraBinding
        val previousUseCases = listOfNotNull<UseCase>(cameraPreview, imageCapture).toTypedArray()
        ++zoomRequest
        ++focusRequest
        ++torchRequest
        camera?.let { previous ->
            previous.cameraControl.enableTorch(false)
            previous.cameraControl.cancelFocusAndMetering()
            previous.cameraInfo.torchState.removeObservers(this)
        }
        camera?.cameraInfo?.zoomState?.removeObservers(this)
        camera = null
        zoomOperation = null
        torchOperation = null
        focusOperation = null
        focusIndicator.visibility = View.INVISIBLE
        requestedZoomRatio = 1f
        imageCapture = null
        cameraPreview = null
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
                if (previousUseCases.isNotEmpty()) cameraProvider.unbind(*previousUseCases)
                val active = cameraProvider.bindToLifecycle(this, activeSelector, cameraPreview, capture)
                camera = active
                this.cameraPreview = cameraPreview
                imageCapture = capture
                active.cameraInfo.zoomState.observe(this) { updateZoomControls() }
                active.cameraInfo.torchState.observe(this) { updateTorchControls() }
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
        if (capturing || returning || importing || pickingImages || names.size >= limit || zoomOperation?.isDone == false || torchOperation?.isDone == false) return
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
            if (capturing || returning || importing || pickingImages) return@icon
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
        if (capturing || returning || importing || pickingImages || names.isEmpty()) return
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
        ++focusRequest
        ++torchRequest
        importCancellation.getAndSet(null)?.cancel()
        camera?.cameraInfo?.torchState?.removeObservers(this)
        camera?.cameraControl?.enableTorch(false)
        camera?.cameraInfo?.zoomState?.removeObservers(this)
        camera = null
        zoomOperation = null
        val ownedUseCases = listOfNotNull<UseCase>(cameraPreview, imageCapture).toTypedArray()
        if (ownedUseCases.isNotEmpty()) provider?.unbind(*ownedUseCases)
        cameraPreview = null
        imageCapture = null
        if (::strip.isInitialized) strip.removeAllViews()
        if (::gallery.isInitialized) gallery.setImageDrawable(null)
        thumbnails.values.forEach { it.recycle() }
        thumbnails.clear()
        cameraExecutor.shutdownNow()
        super.onDestroy()
    }

    override fun onStop() {
        ++torchRequest
        camera?.cameraControl?.enableTorch(false)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (::shutter.isInitialized) updateControls()
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
}
