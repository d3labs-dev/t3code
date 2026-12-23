package com.margelo.nitro.app.t3uikit

import android.content.Context
import java.io.File

/** The paths used here that T3Platform's T3codeFolder.kt keeps out of the cache. */
private val USER_FOLDERS = setOf(AttachmentImporter.ATTACHMENTS_REL_DIR, "phone-background")

/** The file at a T3Platform path. */
internal fun t3codeFile(context: Context, path: String): File {
  val isUserFile = path.substringBefore('/') in USER_FOLDERS
  return File(File(if (isUserFile) context.filesDir else context.cacheDir, "t3code"), path)
}
