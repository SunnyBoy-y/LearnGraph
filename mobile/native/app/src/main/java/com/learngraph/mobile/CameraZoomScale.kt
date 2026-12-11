package com.learngraph.mobile

import kotlin.math.exp
import kotlin.math.ln

internal object CameraZoomScale {
    fun position(ratio: Float, min: Float, max: Float): Float {
        require(min > 0f && max >= min && ratio.isFinite() && min.isFinite() && max.isFinite())
        if (min == max) return 0f
        return (ln((ratio.coerceIn(min, max) / min).toDouble()) / ln((max / min).toDouble())).toFloat().coerceIn(0f, 1f)
    }
    fun ratio(position: Float, min: Float, max: Float): Float {
        require(min > 0f && max >= min && position.isFinite() && min.isFinite() && max.isFinite())
        return (min * exp(position.coerceIn(0f, 1f) * ln((max / min).toDouble()))).toFloat().coerceIn(min, max)
    }
}
