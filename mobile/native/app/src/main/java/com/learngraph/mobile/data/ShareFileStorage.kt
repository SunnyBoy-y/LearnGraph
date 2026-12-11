package com.learngraph.mobile.data

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

internal object ShareFileStorage {
    fun copyLimited(input: InputStream, output: OutputStream, limit: Long) {
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        var total = 0L
        while (true) {
            val count = input.read(buffer)
            if (count < 0) return
            total += count
            if (total > limit) throw IOException("Shared file exceeds $limit bytes")
            output.write(buffer, 0, count)
        }
    }

    fun prune(directory: File, activePaths: List<String>) {
        val keep = activePaths.filter { it.isNotBlank() }.mapTo(HashSet()) { File(it).absolutePath }
        directory.listFiles()?.filter { it.isFile && it.absolutePath !in keep }?.forEach { it.delete() }
    }
}
