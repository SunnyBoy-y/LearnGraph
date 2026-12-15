package com.learngraph.mobile.data

import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentHashMap

/** Bounded-memory exports. A file becomes visible to the download UI only after close. */
internal class ChunkedDownloadStorage(private val directory: File) {
    companion object {
        const val MAX_BYTES = 2L * 1024 * 1024 * 1024
        const val CHUNK_BYTES = 256 * 1024
        const val MAX_TRANSFERS = 4
    }

    private data class Transfer(
        val owner: String,
        val file: File,
        val output: FileOutputStream,
        val expected: Long,
        var written: Long = 0,
        var lastActivity: Long = System.nanoTime(),
    )

    private val transfers = ConcurrentHashMap<String, Transfer>()

    @Synchronized
    fun begin(id: String, owner: String, name: String, size: Long): File {
        require(size in 0..MAX_BYTES) { "导出文件超过 2 GiB 上限" }
        require(name.isNotBlank() && name !in setOf(".", "..") && !name.contains('/') && !name.contains('\\')) { "文件名无效" }
        require(transfers.size < MAX_TRANSFERS) { "同时导出的文件过多，请稍后重试" }
        require(!transfers.containsKey(id)) { "重复的下载任务" }
        check(directory.isDirectory || directory.mkdirs()) { "无法创建下载目录" }
        check(directory.usableSpace >= size + 16L * 1024 * 1024) { "手机剩余存储空间不足" }
        val dot = name.lastIndexOf('.').takeIf { it > 0 } ?: name.length
        var suffix = 0
        var file: File
        do {
            file = File(directory, if (suffix == 0) name else "${name.take(dot)}($suffix)${name.substring(dot)}")
            suffix++
        } while (!file.createNewFile())
        try {
            transfers[id] = Transfer(owner, file, FileOutputStream(file), size)
            return file
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    @Synchronized
    fun append(id: String, owner: String, bytes: ByteArray): Long {
        val transfer = owned(id, owner)
        try {
            require(bytes.size <= CHUNK_BYTES) { "单个下载分块过大" }
            require(transfer.written + bytes.size <= transfer.expected) { "下载字节数超过声明的文件大小" }
            transfer.output.write(bytes)
            transfer.written += bytes.size
            transfer.lastActivity = System.nanoTime()
            return transfer.written
        } catch (error: Exception) {
            abort(id, owner)
            throw error
        }
    }

    @Synchronized
    fun finish(id: String, owner: String): File {
        val transfer = owned(id, owner)
        try {
            check(transfer.written == transfer.expected) { "文件传输不完整，请重新导出" }
            transfer.output.close()
            transfers.remove(id)
            return transfer.file
        } catch (error: Exception) {
            abort(id, owner)
            throw error
        }
    }

    @Synchronized
    fun abort(id: String, owner: String): Boolean {
        val transfer = transfers[id] ?: return false
        require(transfer.owner == owner) { "下载任务不属于当前页面" }
        transfers.remove(id)
        runCatching { transfer.output.close() }
        transfer.file.delete()
        return true
    }

    @Synchronized
    fun abortAny(id: String): Boolean = transfers[id]?.let { abort(id, it.owner) } ?: false

    @Synchronized
    fun ownedIds(owner: String): List<String> = transfers.filterValues { it.owner == owner }.keys.toList()

    @Synchronized
    fun expiredIds(idleNanos: Long): List<String> = transfers.filterValues {
        System.nanoTime() - it.lastActivity > idleNanos
    }.keys.toList()

    private fun owned(id: String, owner: String): Transfer {
        val transfer = transfers[id] ?: error("下载任务已取消或已结束")
        require(transfer.owner == owner) { "下载任务不属于当前页面" }
        return transfer
    }
}
