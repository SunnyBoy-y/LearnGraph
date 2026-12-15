package com.learngraph.mobile.util

import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PhotoPolicyTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun boundsLargeLandscapeAndPortraitDecode() {
        for ((width, height) in listOf(12000 to 9000, 9000 to 12000, 4000 to 3000, 1600 to 1200, 1 to 16000)) {
            val sample = PhotoPolicy.sampleSize(width, height)
            assertTrue(maxOf(width, height) / sample <= 1600)
            assertEquals(0, sample and (sample - 1))
        }
    }

    @Test fun doesNotUpscaleSmallImages() {
        assertEquals(1, PhotoPolicy.sampleSize(300, 200))
    }

    @Test fun rejectsInvalidImageDimensions() {
        assertThrows(IllegalArgumentException::class.java) { PhotoPolicy.sampleSize(-1, -1) }
        assertThrows(IllegalArgumentException::class.java) { PhotoPolicy.sampleSize(0, 100) }
    }

    @Test fun thumbnailsHaveSeparateSmallDecodeBudget() {
        assertEquals(32, PhotoPolicy.sampleSize(4000, 3000, 160))
    }

    @Test fun validatesSelectionsAndPreservesOrder() {
        val directory = folder.newFolder("batch")
        File(directory, "photo-first.jpg").writeText("first")
        File(directory, "photo-second.jpg").writeText("second")
        val selected = PhotoPolicy.selectedFiles(directory, listOf("photo-second.jpg", "../outside.jpg", "photo-first.jpg", "photo-first.jpg", "photo-missing.jpg"))
        assertEquals(listOf("photo-second.jpg", "photo-first.jpg"), selected.map { it.name })
    }

    @Test fun boundsBatchSize() {
        val directory = folder.newFolder("batch")
        val names = (1..30).map { "photo-$it.jpg".also { name -> File(directory, name).writeText("photo") } }
        assertEquals(10, PhotoPolicy.selectedFiles(directory, names).size)
    }
}
