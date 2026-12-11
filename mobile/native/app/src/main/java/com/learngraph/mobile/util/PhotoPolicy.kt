package com.learngraph.mobile.util

import java.io.File

internal object PhotoPolicy {
    const val MAX_PHOTOS = 10
    const val MAX_DIMENSION = 1600
    const val MAX_JPEG_BYTES = 1_000_000

    fun sampleSize(width: Int, height: Int, maxDimension: Int = MAX_DIMENSION): Int {
        require(width > 0 && height > 0 && maxDimension > 0)
        var sample = 1
        while (maxOf(width, height) / sample > maxDimension) sample *= 2
        return sample
    }

    fun selectedFiles(directory: File, names: List<String>): List<File> =
        names.distinct().take(MAX_PHOTOS).mapNotNull { name ->
            if (!name.matches(Regex("photo-[a-zA-Z0-9-]+\\.jpg"))) return@mapNotNull null
            File(directory, name).takeIf { it.isFile && it.canonicalFile.parentFile == directory.canonicalFile }
        }
}
