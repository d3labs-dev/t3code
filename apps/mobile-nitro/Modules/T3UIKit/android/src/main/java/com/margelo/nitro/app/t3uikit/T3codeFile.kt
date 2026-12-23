package com.margelo.nitro.app.t3uikit

import android.content.Context
import java.io.File

/** The file at a T3Platform path. Attachments are among the paths its T3codeFolder.kt keeps out of the cache. */
internal fun t3codeFile(context: Context, path: String): File {
  val isAttachment = path.substringBefore('/') == AttachmentImporter.ATTACHMENTS_REL_DIR
  return File(File(if (isAttachment) context.filesDir else context.cacheDir, "t3code"), path)
}
