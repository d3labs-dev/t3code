package com.margelo.nitro.app.t3platform

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.util.Base64
import java.io.File

/** Photos of Bots, which the app hands over so a push that starts the app cold can show them. */
internal object BotPhotos {
  private const val DIRECTORY = "bot-avatars"
  private const val MAX_FILES = 64
  private const val ICON_PX = 192
  private val REFERENCE = Regex("^avatar:([0-9a-f]{64})\\.(?:webp|png|jpeg|gif)$")

  fun save(context: Context, reference: String, dataUrl: String) {
    val file = file(context, reference) ?: return
    if (file.exists()) return
    val bytes = Base64.decode(dataUrl.substringAfter("base64,", ""), Base64.DEFAULT)
    if (bytes.isEmpty()) return
    file.parentFile?.mkdirs()
    val partial = File(file.path + ".partial")
    partial.writeBytes(bytes)
    partial.renameTo(file)
    file.parentFile?.listFiles()?.sortedByDescending { it.lastModified() }
      ?.drop(MAX_FILES)?.forEach { it.delete() }
  }

  fun find(context: Context, reference: String?): Bitmap? =
    reference?.let { file(context, it) }?.let { BitmapFactory.decodeFile(it.path) }?.let(::round)

  private fun file(context: Context, reference: String): File? =
    REFERENCE.matchEntire(reference)?.groupValues?.get(1)
      ?.let { File(File(context.filesDir, DIRECTORY), it) }

  // One UI and older Android shades draw a conversation's icon unclipped, so the circle has to be
  // in the bitmap.
  private fun round(photo: Bitmap): Bitmap {
    val scale = ICON_PX / minOf(photo.width, photo.height).toFloat()
    val crop = Matrix().apply {
      setScale(scale, scale)
      postTranslate((ICON_PX - photo.width * scale) / 2, (ICON_PX - photo.height * scale) / 2)
    }
    val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
      shader = BitmapShader(photo, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        .apply { setLocalMatrix(crop) }
    }
    val radius = ICON_PX / 2f
    return Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
      .also { Canvas(it).drawCircle(radius, radius, radius, paint) }
  }
}
