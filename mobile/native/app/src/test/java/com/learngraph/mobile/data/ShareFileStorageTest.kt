package com.learngraph.mobile.data

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException

class ShareFileStorageTest {
    @get:Rule val temporary = TemporaryFolder()

    @Test fun keepsSharedFileByPathEvenWhenItsMetadataHasAnotherId() {
        val directory = temporary.newFolder("inbox")
        val shared = File(directory, "file-uuid.txt").apply { writeText("shared content") }
        ShareFileStorage.prune(directory, listOf(shared.absolutePath))
        assertEquals("shared content", shared.readText())
    }

    @Test fun onlyRemovesFilesThatAreNoLongerReferenced() {
        val directory = temporary.newFolder("inbox")
        val keep = File(directory, "keep.pdf").apply { writeText("pdf") }
        val orphan = File(directory, "orphan.pdf").apply { writeText("unused") }
        ShareFileStorage.prune(directory, listOf(keep.absolutePath, ""))
        assertTrue(keep.exists())
        assertFalse(orphan.exists())
    }

    @Test fun clearingInboxRemovesItsFilesButNotFilesOutsideIt() {
        val directory = temporary.newFolder("inbox")
        val outside = temporary.newFile("outside.txt")
        File(directory, "shared.txt").writeText("content")
        ShareFileStorage.prune(directory, emptyList())
        assertEquals(0, directory.listFiles()!!.size)
        assertTrue(outside.exists())
    }

    @Test fun allowsTheExactFileSizeLimit() {
        val source = ByteArray(16384) { (it % 128).toByte() }
        val output = ByteArrayOutputStream()
        ShareFileStorage.copyLimited(ByteArrayInputStream(source), output, source.size.toLong())
        assertArrayEquals(source, output.toByteArray())
    }

    @Test fun stopsReadingAsSoonAsTheSizeLimitIsExceeded() {
        val source = ByteArrayInputStream(ByteArray(32768))
        val output = ByteArrayOutputStream()
        try {
            ShareFileStorage.copyLimited(source, output, 8192)
            fail("Expected an oversized share to be rejected")
        } catch (_: IOException) {
            assertEquals(8192, output.size())
            assertTrue(source.available() > 0)
        }
    }

    @Test fun supportsEmptyFiles() {
        val output = ByteArrayOutputStream()
        ShareFileStorage.copyLimited(ByteArrayInputStream(byteArrayOf()), output, 15)
        assertEquals(0, output.size())
    }
}
