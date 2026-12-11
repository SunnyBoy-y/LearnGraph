package com.learngraph.mobile.util

import java.io.InputStream
import java.io.OutputStream
import java.io.InterruptedIOException

internal object PhotoImportPolicy {
    const val MAX_SOURCE_BYTES = 32L * 1024 * 1024
    fun copy(input: InputStream, output: OutputStream, limit: Long = MAX_SOURCE_BYTES): Long {
        require(limit > 0)
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            if (Thread.currentThread().isInterrupted) throw InterruptedIOException("Photo import cancelled")
            val count = input.read(buffer)
            if (count < 0) break
            if (count == 0) continue
            total += count
            require(total <= limit) { "图片超过 32 MiB，请选择较小的图片" }
            output.write(buffer, 0, count)
        }
        require(total > 0) { "图片内容为空" }
        return total
    }
}
