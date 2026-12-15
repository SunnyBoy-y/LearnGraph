package com.learngraph.mobile.data

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ChunkedDownloadStorageTest {
    @get:Rule val temp = TemporaryFolder()
    private fun storage() = ChunkedDownloadStorage(temp.root)

    @Test fun writesAndClosesOnlyExactDeclaredBytes() {
        val storage = storage()
        storage.begin("one", "owner", "report.txt", 6)
        assertEquals(3L, storage.append("one", "owner", "abc".toByteArray()))
        assertEquals(6L, storage.append("one", "owner", "def".toByteArray()))
        assertEquals("abcdef", storage.finish("one", "owner").readText())
    }

    @Test fun acceptsTwoGiBMetadataWithoutAllocatingTwoGiBInMemory() {
        val storage = storage()
        assertEquals(2L * 1024 * 1024 * 1024, ChunkedDownloadStorage.MAX_BYTES)
        val file = storage.begin("large", "owner", "large.bin", ChunkedDownloadStorage.MAX_BYTES)
        assertEquals(0L, file.length())
        assertTrue(storage.abort("large", "owner"))
        assertFalse(file.exists())
    }

    @Test fun rejectsBeyondTwoGiBAndInvalidSizesWithoutCreatingFiles() {
        val storage = storage()
        for (size in listOf(-1L, ChunkedDownloadStorage.MAX_BYTES + 1)) {
            assertThrows(IllegalArgumentException::class.java) { storage.begin("one", "owner", "file", size) }
        }
        assertEquals(0, temp.root.listFiles()!!.size)
    }

    @Test fun rejectsOversizedChunksAndCleansPartialFile() {
        val storage = storage()
        val file = storage.begin("one", "owner", "file", 1024 * 1024)
        assertThrows(IllegalArgumentException::class.java) {
            storage.append("one", "owner", ByteArray(ChunkedDownloadStorage.CHUNK_BYTES + 1))
        }
        assertFalse(file.exists())
    }

    @Test fun incompleteAndOverrunTransfersCannotBecomeCompletedFiles() {
        val storage = storage()
        val short = storage.begin("short", "owner", "short", 6)
        storage.append("short", "owner", "abc".toByteArray())
        assertThrows(IllegalStateException::class.java) { storage.finish("short", "owner") }
        assertFalse(short.exists())
        val long = storage.begin("long", "owner", "long", 2)
        assertThrows(IllegalArgumentException::class.java) { storage.append("long", "owner", "abc".toByteArray()) }
        assertFalse(long.exists())
    }

    @Test fun anotherOwnerCannotWriteFinishOrDeleteATransfer() {
        val storage = storage()
        val file = storage.begin("one", "owner", "file", 3)
        assertThrows(IllegalArgumentException::class.java) { storage.append("one", "other", "abc".toByteArray()) }
        assertThrows(IllegalArgumentException::class.java) { storage.finish("one", "other") }
        assertThrows(IllegalArgumentException::class.java) { storage.abort("one", "other") }
        assertTrue(file.exists())
        storage.append("one", "owner", "abc".toByteArray())
        assertEquals("abc", storage.finish("one", "owner").readText())
    }

    @Test fun duplicateNamesAreReservedAndZeroByteExportsAreValid() {
        val storage = storage()
        storage.begin("one", "owner", "report.txt", 0)
        storage.begin("two", "owner", "report.txt", 0)
        assertEquals("report.txt", storage.finish("one", "owner").name)
        assertEquals("report(1).txt", storage.finish("two", "owner").name)
    }

    @Test fun cancellationAndExpiryOnlyAffectOwnedPartialFiles() {
        val storage = storage()
        val file = storage.begin("one", "owner", "file", 6)
        storage.append("one", "owner", "abc".toByteArray())
        assertEquals(listOf("one"), storage.ownedIds("owner"))
        assertEquals(emptyList<String>(), storage.ownedIds("other"))
        assertEquals(listOf("one"), storage.expiredIds(0))
        assertTrue(storage.abortAny("one"))
        assertFalse(file.exists())
        assertEquals(emptyList<String>(), storage.ownedIds("owner"))
    }

    @Test fun refusesTraversalNamesAndExcessiveConcurrentExports() {
        val storage = storage()
        for (name in listOf("..", ".", "../escape", "folder/file", "folder\\file")) {
            assertThrows(IllegalArgumentException::class.java) { storage.begin("one", "owner", name, 0) }
        }
        repeat(4) { storage.begin("id$it", "owner", "file$it", 0) }
        assertThrows(IllegalArgumentException::class.java) { storage.begin("extra", "owner", "extra", 0) }
        storage.ownedIds("owner").forEach { storage.abort(it, "owner") }
    }
}
