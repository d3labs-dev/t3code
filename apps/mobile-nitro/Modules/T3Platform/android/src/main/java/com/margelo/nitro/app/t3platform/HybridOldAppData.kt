package com.margelo.nitro.app.t3platform

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.util.Base64
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

class HybridOldAppData : HybridOldAppDataSpec() {
  private val context get() = AndroidHost.context.applicationContext

  private fun oldFile(path: String) = File(context.filesDir, path)

  private fun isReadable(file: File) = file.isFile && file.canRead()

  override fun exists(): Boolean = oldFile(DATABASE).exists()

  override fun readSecret(name: String): String? {
    val saved = context.getSharedPreferences("SecureStore", Context.MODE_PRIVATE)
      .getString("key_v1-$name", null) ?: return null
    val item = JSONObject(saved)
    val key = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      .getKey("AES/GCM/NoPadding:key_v1:keystoreUnauthenticated", null) as SecretKey
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    val iv = Base64.decode(item.getString("iv"), Base64.DEFAULT)
    cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(item.getInt("tlen"), iv))
    return String(cipher.doFinal(Base64.decode(item.getString("ct"), Base64.DEFAULT)), Charsets.UTF_8)
  }

  /** SQLite rewrites a database's files when it opens and closes it, so this opens a copy. */
  override fun readPreferences(): String? {
    val folder = File(context.cacheDir, "old-app-database")
    try {
      for (suffix in listOf("", "-wal")) {
        val file = oldFile(DATABASE + suffix)
        if (file.exists()) file.copyTo(File(folder, "copy.db$suffix"), overwrite = true)
      }
      return SQLiteDatabase
        .openDatabase(File(folder, "copy.db").path, null, SQLiteDatabase.OPEN_READWRITE)
        .use { database ->
          database.rawQuery("SELECT payload FROM client_preferences", null).use { rows ->
            if (rows.moveToFirst()) rows.getString(0) else null
          }
        }
    } catch (_: SQLiteException) {
      return null
    } finally {
      folder.deleteRecursively()
    }
  }

  override fun readFile(path: String): String? = oldFile(path).takeIf(::isReadable)?.readText()

  override fun listFiles(directory: String): Array<String> =
    oldFile(directory).listFiles(File::isFile).orEmpty().map(File::getName).toTypedArray()

  override fun copyFile(path: String, destination: String): Boolean {
    val source = oldFile(path)
    if (!isReadable(source)) return false
    val folder = t3codeFolder(context, destination.substringBefore('/'))
    source.copyTo(File(folder, destination), overwrite = true)
    return true
  }

  companion object : HybridOldAppDataSpec.Companion {
    private const val DATABASE = "SQLite/t3code-client.db"

    override fun constructor() = HybridOldAppData()
  }
}
