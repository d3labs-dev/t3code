package com.margelo.nitro.app.t3platform

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PathMeasure
import android.graphics.RectF
import androidx.core.graphics.PathParser
import org.json.JSONException
import org.json.JSONObject
import kotlin.math.hypot

/** The faces of Bots with a shape avatar, which the app hands over so a cold push can draw them. */
internal object BotFaces {
  private const val STORE = "t3-bot-faces"
  private const val FACES = "faces"
  private const val ICON_PX = 192

  // The farthest point of the shape's outline, as a share of the disc's radius.
  private const val SHAPE_REACH = 0.9f
  private const val OUTLINE_SAMPLE_STEP = 0.25f

  /** Replaces every saved face with [facesJson], an object of faces keyed by Bot id. */
  fun save(context: Context, facesJson: String) {
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
      .putString(FACES, facesJson).apply()
  }

  /** The Bot's face on a round disc, or null when the app saved none for it. */
  fun draw(context: Context, botId: String?): Bitmap? {
    val faces = context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(FACES, null)
    if (botId.isNullOrBlank() || faces == null) return null
    return try {
      JSONObject(faces).optJSONObject(botId)?.let(::render)
    } catch (_: JSONException) {
      null
    } catch (_: RuntimeException) {
      // PathParser's error for path data it cannot read.
      null
    }
  }

  private fun render(face: JSONObject): Bitmap {
    val body = PathParser.createPathFromPathData(face.getString("body"))
    val eyes = PathParser.createPathFromPathData(face.getString("eyes"))
    val strokeWidth = face.getDouble("strokeWidth").toFloat()
    val bounds = RectF().also { body.computeBounds(it, true) }
    val radius = ICON_PX / 2f
    val scale = radius * SHAPE_REACH /
      (reach(body, bounds.centerX(), bounds.centerY()) + strokeWidth / 2)
    return Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888).also {
      Canvas(it).apply {
        drawCircle(radius, radius, radius, fill(face.argb("disc")))
        translate(radius, radius)
        scale(scale, scale)
        translate(-bounds.centerX(), -bounds.centerY())
        drawPath(body, fill(face.argb("fill")))
        if (!face.isNull("stroke")) {
          drawPath(
            body,
            Paint(Paint.ANTI_ALIAS_FLAG).apply {
              style = Paint.Style.STROKE
              color = face.argb("stroke")
              this.strokeWidth = strokeWidth
            },
          )
        }
        drawPath(eyes, fill(face.argb("eyeColor")))
      }
    }
  }

  /** How far the outline gets from ([x], [y]). */
  private fun reach(path: Path, x: Float, y: Float): Float {
    val measure = PathMeasure(path, true)
    val point = FloatArray(2)
    var farthest = 0f
    do {
      var distance = 0f
      while (distance < measure.length) {
        measure.getPosTan(distance, point, null)
        farthest = maxOf(farthest, hypot(point[0] - x, point[1] - y))
        distance += OUTLINE_SAMPLE_STEP
      }
    } while (measure.nextContour())
    return farthest
  }

  private fun fill(argb: Int) = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = argb }

  // Colors arrive as packed ARGB, signed or not, so they need no CSS parsing here.
  private fun JSONObject.argb(name: String) = getLong(name).toInt()
}
