package com.learngraph.mobile.util

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class PhotoImportPolicyTest {
    @Test fun boundedCopyPreservesSelectedImageBytes() {
        val bytes = ByteArray(512) { it.toByte() }
        val output = ByteArrayOutputStream()
        assertEquals(512L, PhotoImportPolicy.copy(ByteArrayInputStream(bytes), output, 512))
        assertArrayEquals(bytes, output.toByteArray())
    }
    @Test(expected = IllegalArgumentException::class) fun oversizedImagesAreRejectedBeforeUnboundedWrites() {
        PhotoImportPolicy.copy(ByteArrayInputStream(ByteArray(513)), ByteArrayOutputStream(), 512)
    }
    @Test(expected = IllegalArgumentException::class) fun emptyDocumentsAreNotImportedAsPhotos() {
        PhotoImportPolicy.copy(ByteArrayInputStream(ByteArray(0)), ByteArrayOutputStream())
    }
}
