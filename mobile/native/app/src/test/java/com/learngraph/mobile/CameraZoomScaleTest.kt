package com.learngraph.mobile

import org.junit.Assert.assertEquals
import org.junit.Test

class CameraZoomScaleTest {
    @Test fun nativeZoomRangeRoundTripsAcrossTheDial() {
        for (ratio in listOf(0.6f, 1f, 2f, 3f, 5f, 10f)) {
            assertEquals(ratio, CameraZoomScale.ratio(CameraZoomScale.position(ratio, 0.6f, 10f), 0.6f, 10f), 0.0001f)
        }
    }
    @Test fun dialClampsAtBothActualLensBounds() {
        assertEquals(0.6f, CameraZoomScale.ratio(-2f, 0.6f, 10f), 0f)
        assertEquals(10f, CameraZoomScale.ratio(2f, 0.6f, 10f), 0f)
    }
    @Test fun fixedFocusCameraCanHaveAConstantZoomRange() {
        assertEquals(0f, CameraZoomScale.position(1f, 1f, 1f), 0f)
        assertEquals(1f, CameraZoomScale.ratio(0.8f, 1f, 1f), 0f)
    }
    @Test(expected = IllegalArgumentException::class) fun invalidInputCannotReachCameraControl() {
        CameraZoomScale.position(Float.NaN, 0.6f, 10f)
    }
}
