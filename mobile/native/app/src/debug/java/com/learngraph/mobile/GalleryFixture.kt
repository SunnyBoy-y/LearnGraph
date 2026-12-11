package com.learngraph.mobile

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import java.io.File
import java.util.UUID
import org.json.JSONObject

/** Own synthetic image only; never selects or removes the user's existing photographs. */
internal class GalleryFixture(private val context: Context) {
    private var owned: Uri? = null
    fun create() {
        check(Build.VERSION.SDK_INT >= 29)
        check(context.packageName == "com.learngraph.mobile.v016repair")
        val resolver = context.contentResolver
        val name = "lg-camera-fixture-${UUID.randomUUID()}.png"
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
            put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/LGCameraValidation")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = requireNotNull(resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values))
        owned = uri
        val bitmap = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888)
        try {
            bitmap.eraseColor(Color.rgb(70, 115, 160))
            Canvas(bitmap).drawRect(40f, 25f, 120f, 95f, Paint().apply { color = Color.rgb(245, 205, 90) })
            resolver.openOutputStream(uri)!!.use { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            resolver.update(uri, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
            File(requireNotNull(context.getExternalFilesDir("stability-tests")), "gallery-fixture.json")
                .writeText(JSONObject().put("uri", uri.toString()).put("name", name).put("album", "LGCameraValidation").toString())
        } finally { bitmap.recycle() }
    }
    fun close() { owned?.let { runCatching { context.contentResolver.delete(it, null, null) } }; owned = null }
}
