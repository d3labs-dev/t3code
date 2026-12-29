package com.margelo.nitro.app.t3platform

import android.content.Context
import java.io.File

/**
 * Android empties the cache folder when space runs low, so what the user made stays out of it.
 * Upstream reads some of these as document files, which HybridT3Platform keeps in the same folder.
 */
private val USER_FILES = setOf(
  "preferences.json",
  "composer-drafts.json",
  "draft-attachments.json",
  "composer-attachments",
  "thread-outbox.json",
  "review-comments.json",
  "pull-request-drafts.json",
  "phone-background",
  "old-app-copied",
)

/** The folder that holds [name], the first segment of a T3Platform file path. */
internal fun t3codeFolder(context: Context, name: String): File =
  File(if (name in USER_FILES) context.filesDir else context.cacheDir, "t3code")
