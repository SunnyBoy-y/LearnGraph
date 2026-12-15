package com.learngraph.mobile

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.accessibility.AccessibilityNodeInfo
import androidx.core.view.ViewCompat
import java.util.Locale
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/** A draggable camera-style graduated wheel, backed by the real lens zoom range. */
internal class ZoomDialView(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND; typeface = Typeface.DEFAULT }
    private var min = 1f
    private var max = 1f
    private var ratio = 1f
    private var downX = 0f
    private var downPosition = 0f
    private var dragging = false
    private var detent = 0
    private var lastHaptic = 0L
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val travel get() = dp(420f)
    var onRatioChanged: ((Float) -> Unit)? = null

    init {
        contentDescription = "相机变焦"
        isFocusable = true
        isClickable = true
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    }

    fun setZoom(minimum: Float, maximum: Float, value: Float) {
        if (!minimum.isFinite() || !maximum.isFinite() || !value.isFinite() || minimum <= 0f || maximum < minimum) return
        min = minimum; max = maximum; ratio = value.coerceIn(min, max)
        ViewCompat.setStateDescription(this, String.format(Locale.CHINA, "%.1f 倍", ratio))
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (max <= min) return
        val center = width / 2f
        val radius = dp(250f)
        val originY = radius + dp(35f)
        val position = CameraZoomScale.position(ratio, min, max)
        fun tick(at: Float, major: Boolean, label: String? = null) {
            val angle = ((at - position) * travel / radius).toDouble()
            if (abs(angle) > 1.1) return
            val x = center + (sin(angle) * radius).toFloat()
            if (x < dp(10f) || x > width - dp(10f)) return
            val y = originY - (cos(angle) * radius).toFloat()
            val length = dp(if (major) 16f else 8f)
            paint.color = if (major) Color.WHITE else 0x998B9099.toInt()
            paint.strokeWidth = dp(if (major) 1.5f else 1f)
            canvas.drawLine(x, y, x + (sin(angle) * length).toFloat(), y - (cos(angle) * length).toFloat(), paint)
            if (label != null) {
                paint.textSize = 11f * resources.displayMetrics.scaledDensity
                paint.textAlign = Paint.Align.CENTER
                canvas.drawText(label, x, y + dp(20f), paint)
            }
        }
        for (index in 0..80) tick(index / 80f, false)
        (listOf(min, 1f, 2f, 3f, 5f, max)).filter { it in min..max }.distinct().forEach {
            val label = if (it % 1f < 0.01f) "${it.toInt()}" else String.format(Locale.US, "%.1f", it)
            tick(CameraZoomScale.position(it, min, max), true, label)
        }
        paint.color = 0xFFFFD866.toInt()
        paint.strokeWidth = dp(2.5f)
        canvas.drawLine(center, dp(27f), center, dp(40f), paint)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!isEnabled || max <= min) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downPosition = CameraZoomScale.position(ratio, min, max)
                dragging = false
                parent?.requestDisallowInterceptTouchEvent(true)
            }
            MotionEvent.ACTION_MOVE -> {
                if (abs(event.x - downX) > slop) dragging = true
                if (dragging) change((downPosition + (downX - event.x) / travel).coerceIn(0f, 1f))
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                parent?.requestDisallowInterceptTouchEvent(false)
                if (!dragging && event.actionMasked == MotionEvent.ACTION_UP) performClick()
            }
        }
        return true
    }

    private fun change(position: Float) {
        ratio = CameraZoomScale.ratio(position, min, max)
        val step = (position * 80).toInt()
        val now = SystemClock.uptimeMillis()
        if (step != detent && now - lastHaptic > 35) {
            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
            detent = step; lastHaptic = now
        }
        onRatioChanged?.invoke(ratio)
        invalidate()
    }

    override fun performClick(): Boolean { super.performClick(); return true }

    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(info)
        info.className = "android.widget.SeekBar"
        info.rangeInfo = AccessibilityNodeInfo.RangeInfo.obtain(AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_FLOAT, min, max, ratio)
        if (isEnabled && max > min) {
            info.addAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            info.addAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
            if (Build.VERSION.SDK_INT >= 24) info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_PROGRESS)
        }
    }

    override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean {
        if (isEnabled && max > min) {
            val current = CameraZoomScale.position(ratio, min, max)
            when (action) {
                AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> { change((current + 0.04f).coerceAtMost(1f)); return true }
                AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> { change((current - 0.04f).coerceAtLeast(0f)); return true }
            }
            if (Build.VERSION.SDK_INT >= 24 && action == AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_PROGRESS.id && arguments != null) {
                val value = arguments.getFloat(AccessibilityNodeInfo.ACTION_ARGUMENT_PROGRESS_VALUE)
                if (value.isFinite()) { change(CameraZoomScale.position(value, min, max)); return true }
            }
        }
        return super.performAccessibilityAction(action, arguments)
    }

    private fun dp(value: Float) = value * resources.displayMetrics.density
}
