package com.margelo.nitro.app.t3platform

import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.io.IOException
import okhttp3.OkHttpClient
import okhttp3.Request

class HybridApkUpdater : HybridApkUpdaterSpec() {
  private val apk: File
    get() = File(AndroidHost.context.cacheDir, "apk-updates/update.apk")

  override fun releasesUrl(): String? {
    val context = AndroidHost.context
    return context.packageManager
      .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
      .metaData?.getString("d3code.releasesUrl")
  }

  override fun installedVersionCode(): Double {
    val context = AndroidHost.context
    val installed = context.packageManager.getPackageInfo(context.packageName, 0)
    return PackageInfoCompat.getLongVersionCode(installed).toDouble()
  }

  override fun download(url: String, onProgress: Callback<(percent: Double) -> Unit>): Promise<Unit> =
    Promise.async {
      apk.parentFile?.mkdirs()
      client.newCall(Request.Builder().url(url).build()).execute().use { response ->
        if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
        val body = response.body ?: throw IOException("HTTP ${response.code} without a file")
        val total = body.contentLength()
        var received = 0L
        var reported = 0L
        apk.outputStream().use { output ->
          val buffer = ByteArray(64 * 1024)
          val input = body.byteStream()
          while (true) {
            val read = input.read(buffer)
            if (read == -1) break
            output.write(buffer, 0, read)
            received += read
            val percent = if (total > 0) received * 100 / total else 0
            if (percent != reported) {
              reported = percent
              onProgress.callAndForget(percent.toDouble())
            }
          }
        }
      }
    }

  override fun openInstaller() {
    val activity = AndroidHost.activity
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
    activity.startActivity(
      Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION),
    )
  }

  override fun removeDownload(): Promise<Unit> = Promise.async { apk.delete() }

  companion object : HybridApkUpdaterSpec.Companion {
    private val client by lazy { OkHttpClient() }

    override fun constructor() = HybridApkUpdater()
  }
}
