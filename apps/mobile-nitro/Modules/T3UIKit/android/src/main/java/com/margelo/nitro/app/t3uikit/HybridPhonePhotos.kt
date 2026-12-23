package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.content.ContentUris
import android.content.pm.PackageManager
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.fragment.app.FragmentActivity
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridImage
import com.margelo.nitro.renderer.HybridImageSpec
import java.lang.ref.WeakReference
import kotlin.coroutines.resume
import kotlin.math.max
import kotlin.math.roundToInt
import kotlinx.coroutines.suspendCancellableCoroutine

class HybridPhonePhotos : HybridPhonePhotosSpec() {
  // A recreated Activity never hears the answer to its predecessor's dialog, so it can ask again.
  private var asking = WeakReference<FragmentActivity>(null)

  override fun requestAccess(): Promise<PhotoAccess?> = Promise.async {
    val activity = AndroidHost.activity
    if (asking.get() === activity) return@async null
    asking = WeakReference(activity)
    val granted = suspendCancellableCoroutine<Map<String, Boolean>> { continuation ->
      Handler(Looper.getMainLooper()).post {
        lateinit var launcher: ActivityResultLauncher<Array<String>>
        launcher = activity.activityResultRegistry.register(
          "t3_photo_access",
          ActivityResultContracts.RequestMultiplePermissions(),
        ) { result ->
          launcher.unregister()
          asking.clear()
          continuation.resume(result)
        }
        launcher.launch(PERMISSIONS)
      }
    }
    when {
      granted[PERMISSIONS.first()] == true -> PhotoAccess.GRANTED
      granted.containsValue(true) -> PhotoAccess.LIMITED
      activity.shouldShowRequestPermissionRationale(PERMISSIONS.first()) -> PhotoAccess.DENIED
      else -> PhotoAccess.BLOCKED
    }
  }

  override fun folders(id: String?): Promise<Array<PhotoFolder>?> = Promise.async {
    val context = AndroidHost.context
    if (PERMISSIONS.none { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) {
      return@async null
    }
    val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    val titles = HashMap<String, String>()
    val photos = HashMap<String, MutableList<String>>()
    context.contentResolver.query(
      collection,
      arrayOf(
        MediaStore.Images.Media._ID,
        MediaStore.Images.Media.BUCKET_ID,
        MediaStore.Images.Media.BUCKET_DISPLAY_NAME,
      ),
      id?.let { "${MediaStore.Images.Media.BUCKET_ID} = ?" },
      id?.let { arrayOf(it) },
      "${MediaStore.Images.Media.DATE_TAKEN}, ${MediaStore.Images.Media._ID}",
    )?.use { rows ->
      while (rows.moveToNext()) {
        val folder = rows.getString(1) ?: continue
        titles[folder] = rows.getString(2).orEmpty()
        photos.getOrPut(folder, ::mutableListOf).add(ContentUris.withAppendedId(collection, rows.getLong(0)).toString())
      }
    }
    photos
      .map { (folder, uris) -> PhotoFolder(folder, titles.getValue(folder), uris.toTypedArray()) }
      .sortedBy { it.title.lowercase() }
      .toTypedArray()
  }

  override fun decode(source: String, maxEdge: Double): Promise<HybridImageSpec> = Promise.async {
    val context = AndroidHost.context
    val encoded =
      if (source.startsWith("content:")) ImageDecoder.createSource(context.contentResolver, Uri.parse(source))
      else ImageDecoder.createSource(t3codeFile(context, source))
    HybridImage(
      ImageDecoder.decodeBitmap(encoded) { decoder, info, _ ->
        val scale = maxEdge / max(info.size.width, info.size.height)
        if (scale < 1) {
          decoder.setTargetSize(
            max(1, (info.size.width * scale).roundToInt()),
            max(1, (info.size.height * scale).roundToInt()),
          )
        }
        // Measuring a picture's colors reads its pixels, which a hardware bitmap doesn't allow.
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      },
    )
  }

  companion object : HybridPhonePhotosSpec.Companion {
    private val PERMISSIONS = when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
        Manifest.permission.READ_MEDIA_IMAGES,
        Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
      )
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
      else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    override fun constructor() = HybridPhonePhotos()
  }
}
