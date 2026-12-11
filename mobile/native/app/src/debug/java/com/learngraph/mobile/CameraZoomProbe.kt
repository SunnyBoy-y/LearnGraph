package com.learngraph.mobile

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.camera.core.Camera
import androidx.camera.core.FocusMeteringResult
import androidx.camera.core.TorchState
import androidx.camera.view.PreviewView
import androidx.lifecycle.lifecycleScope
import com.google.common.util.concurrent.ListenableFuture
import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import kotlin.math.abs

/** Exercises real controls on the isolated debug app; no photo or audio leaves the device. */
internal class CameraZoomProbe(private val output: File) : Application.ActivityLifecycleCallbacks {
    private var started = false

    override fun onActivityResumed(activity: Activity) {
        if (started || activity !is BatchPhotoActivity) return
        started = true
        activity.lifecycleScope.launch {
            val result = JSONObject()
            fun report() { output.parentFile?.mkdirs(); output.writeText(result.toString(2)) }
            try {
                suspend fun waitUntil(predicate: () -> Boolean) = withTimeout(20_000) {
                    while (!predicate()) delay(50)
                }
                fun camera() = field<Camera?>(activity, "camera")
                suspend fun appliedRatio(): Float {
                    val future = field<ListenableFuture<Void>?>(activity, "zoomOperation")
                        ?: error("No native zoom operation was submitted")
                    waitUntil { future.isDone }
                    future.get()
                    return camera()?.cameraInfo?.zoomState?.value?.zoomRatio ?: error("No zoom state")
                }
                val decor = activity.window.decorView
                waitUntil { activity.hasWindowFocus() && camera()?.cameraInfo?.zoomState?.value != null }
                val preview = views(decor).filterIsInstance<PreviewView>().single()
                val dial = views(decor).filterIsInstance<ZoomDialView>().single()
                waitUntil {
                    preview.isLaidOut && preview.width > 0 && preview.height > 0 && dial.isEnabled &&
                        preview.previewStreamState.value == PreviewView.StreamState.STREAMING
                }
                result.put("previewWidth", preview.width).put("previewHeight", preview.height)
                if (android.os.Build.VERSION.SDK_INT >= 29) {
                    result.put("minimumScalingSpan", android.view.ViewConfiguration.get(activity).scaledMinimumScalingSpan)
                }
                fun control(label: String) = views(decor).first { it.contentDescription?.toString() == label }
                val initial = appliedRatio()
                val state = requireNotNull(camera()?.cameraInfo?.zoomState?.value)
                check(state.maxZoomRatio > state.minZoomRatio) { "This lens does not support zoom" }
                result.put("minRatio", state.minZoomRatio).put("maxRatio", state.maxZoomRatio).put("initialRatio", initial)

                tap(preview)
                val focus = field<ListenableFuture<FocusMeteringResult>?>(activity, "focusOperation") ?: error("Tap did not submit native focus")
                waitUntil { focus.isDone }
                result.put("focusCompleted", true).put("focusSuccessful", focus.get().isFocusSuccessful)
                if (camera()?.cameraInfo?.hasFlashUnit() == true) {
                    waitUntil { control("打开手电筒").isEnabled }
                    control("打开手电筒").performClick()
                    val on = field<ListenableFuture<Void>?>(activity, "torchOperation") ?: error("No native torch operation")
                    waitUntil { on.isDone }; on.get()
                    waitUntil { camera()?.cameraInfo?.torchState?.value == TorchState.ON }
                    result.put("torchOn", true)
                    delay(100)
                    control("关闭手电筒").performClick()
                    val off = field<ListenableFuture<Void>?>(activity, "torchOperation") ?: error("No torch off operation")
                    waitUntil { off.isDone }; off.get()
                    waitUntil { camera()?.cameraInfo?.torchState?.value == TorchState.OFF }
                    result.put("torchOff", true)
                }

                result.put("initialRequest", field<Int>(activity, "zoomRequest"))
                pinch(preview, 1.9f)
                result.put("pinchOutRequest", field<Int>(activity, "zoomRequest"))
                val out = appliedRatio()
                check(out > initial + 0.05f) { "Pinch out did not increase native zoom: $initial -> $out" }
                result.put("pinchOutRatio", out)
                pinch(preview, 0.65f)
                val inward = appliedRatio()
                check(inward < out - 0.05f) { "Pinch in did not decrease native zoom: $out -> $inward" }
                result.put("pinchInRatio", inward)

                dragDial(dial)
                val dialRatio = appliedRatio()
                check(dialRatio > inward + 0.1f)
                result.put("dialRatio", dialRatio)
                control("恢复 1 倍").performClick()
                val reset = appliedRatio()
                check(abs(reset - 1f.coerceIn(state.minZoomRatio, state.maxZoomRatio)) < 0.01f)
                result.put("resetRatio", reset)

                // Drive beyond both hardware bounds, including rapid superseded native requests.
                repeat(4) { pinch(preview, 3.5f) }
                val upper = appliedRatio()
                check(abs(upper - state.maxZoomRatio) < 0.01f)
                result.put("upperClampedRatio", upper)
                repeat(5) { pinch(preview, 0.3f) }
                val lower = appliedRatio()
                check(abs(lower - state.minZoomRatio) < 0.01f)
                result.put("lowerClampedRatio", lower)

                val previous = camera()
                control("切换摄像头").performClick()
                waitUntil { camera() != null && camera() !== previous }
                waitUntil { preview.previewStreamState.value == PreviewView.StreamState.STREAMING }
                val front = appliedRatio()
                check(abs(front - 1f) < 0.01f)
                result.put("frontResetRatio", front)
                result.put("frontHasTorch", camera()?.cameraInfo?.hasFlashUnit())
                if (camera()?.cameraInfo?.hasFlashUnit() == false) check(!control("当前镜头不支持手电筒").isEnabled)
                val frontCamera = camera()
                control("切换摄像头").performClick()
                waitUntil { camera() != null && camera() !== frontCamera }
                waitUntil { preview.previewStreamState.value == PreviewView.StreamState.STREAMING }
                check(abs(appliedRatio() - 1f) < 0.01f)

                pinch(preview, 1.8f)
                result.put("photoZoomRatio", appliedRatio())
                repeat(2) { index ->
                    val shutter = control("拍照")
                    waitUntil { shutter.isEnabled }
                    check(shutter.performClick())
                    waitUntil { views(decor).filterIsInstance<TextView>().any { it.text.toString() == "已拍 ${index + 1} / 10" } }
                }
                waitUntil { control("拍照").isEnabled }
                result.put("capturedPhotos", 2).put("passed", true)
                report()
            } catch (error: Exception) {
                result.put("passed", false).put("error", error.stackTraceToString())
                report()
            } finally {
                runCatching { field<Camera?>(activity, "camera")?.cameraControl?.enableTorch(false) }
            }
        }
    }

    private fun views(view: View): Sequence<View> = sequence {
        yield(view)
        if (view is ViewGroup) for (index in 0 until view.childCount) yieldAll(views(view.getChildAt(index)))
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T> field(activity: Activity, name: String): T =
        activity.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(activity) as T

    private suspend fun pinch(view: View, factor: Float) {
        val start = SystemClock.uptimeMillis()
        val cx = view.width / 2f
        val cy = view.height / 2f
        val span = view.width * when {
            factor > 2f -> 0.14f
            factor >= 1f -> 0.25f
            else -> 0.4f
        }
        val properties = Array(2) { index -> MotionEvent.PointerProperties().apply { id = index; toolType = MotionEvent.TOOL_TYPE_FINGER } }
        fun send(action: Int, fingers: Int, halfSpan: Float) {
            val coordinates = Array(fingers) { index -> MotionEvent.PointerCoords().apply {
                x = cx + if (index == 0) -halfSpan else halfSpan
                y = cy
                pressure = 1f
                size = 0.1f
            } }
            val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, fingers, properties, coordinates,
                0, 0, 1f, 1f, 0, 0, android.view.InputDevice.SOURCE_TOUCHSCREEN, 0)
            try { check(view.dispatchTouchEvent(event)) } finally { event.recycle() }
        }
        send(MotionEvent.ACTION_DOWN, 1, span)
        send(MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), 2, span)
        repeat(12) { step ->
            delay(20)
            send(MotionEvent.ACTION_MOVE, 2, span * (1f + (factor - 1f) * (step + 1) / 12f))
        }
        send(MotionEvent.ACTION_POINTER_UP or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT), 2, span * factor)
        send(MotionEvent.ACTION_UP, 1, span * factor)
    }

    private suspend fun tap(view: View) {
        val start = SystemClock.uptimeMillis()
        for (action in intArrayOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
            val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, view.width * 0.4f, view.height * 0.35f, 0)
            try { check(view.dispatchTouchEvent(event)) } finally { event.recycle() }
            delay(80)
        }
    }

    private suspend fun dragDial(view: View) {
        val start = SystemClock.uptimeMillis()
        fun send(action: Int, fraction: Float) {
            val event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, view.width * fraction, view.height * 0.6f, 0)
            try { check(view.dispatchTouchEvent(event)) } finally { event.recycle() }
        }
        send(MotionEvent.ACTION_DOWN, 0.8f)
        repeat(12) { delay(20); send(MotionEvent.ACTION_MOVE, 0.8f - 0.4f * (it + 1) / 12) }
        send(MotionEvent.ACTION_UP, 0.4f)
    }

    override fun onActivityCreated(activity: Activity, state: Bundle?) = Unit
    override fun onActivityStarted(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivityStopped(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
}
