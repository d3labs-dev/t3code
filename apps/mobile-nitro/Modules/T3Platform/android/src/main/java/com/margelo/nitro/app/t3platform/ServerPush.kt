package com.margelo.nitro.app.t3platform

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import com.google.android.gms.tasks.Tasks
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.RemoteMessage
import java.io.IOException
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONException
import org.json.JSONObject

/** D3 Code fork: the user's own servers push to this phone through Expo. */
internal object ServerPush {
  private const val STORE = "d3code-server-push"
  private const val DEVICE_ID = "deviceId"
  private const val ENVIRONMENTS = "environments"
  private const val EXPO_TOKEN_URL = "https://exp.host/--/api/v2/push/getExpoPushToken"
  private val client by lazy { OkHttpClient() }

  @Volatile var tokenListener: (() -> Unit)? = null

  fun isEnabled(context: Context): Boolean = expoProjectId(context) != null

  private fun expoProjectId(context: Context): String? =
    context.packageManager
      .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
      .metaData?.getString("d3code.expoProjectId")?.takeIf { it.isNotBlank() }

  fun expoPushToken(context: Context, deviceId: String): String {
    val token = askExpo(context, deviceId, Tasks.await(FirebaseMessaging.getInstance().token))
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
      .putString(DEVICE_ID, deviceId).apply()
    return token
  }

  /**
   * Google can replace the token while the app is closed, so Expo hears about it from here. When
   * that fails, the next launch tells it.
   */
  fun onNewToken(context: Context, googleToken: String) {
    val deviceId = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      .getString(DEVICE_ID, null) ?: return
    runCatching { askExpo(context, deviceId, googleToken) }
    tokenListener?.invoke()
  }

  /** Expo keeps one token per project and device id, and points it at the last [googleToken]. */
  private fun askExpo(context: Context, deviceId: String, googleToken: String): String {
    val body = JSONObject()
      .put("type", "fcm")
      .put("deviceId", deviceId.lowercase())
      .put("development", false)
      .put("appId", context.packageName)
      .put("deviceToken", googleToken)
      .put("projectId", expoProjectId(context))
    val request = Request.Builder().url(EXPO_TOKEN_URL)
      .post(body.toString().toRequestBody("application/json".toMediaType())).build()
    return client.newCall(request).execute().use { response ->
      if (!response.isSuccessful) throw IOException("Expo answered HTTP ${response.code}")
      JSONObject(response.body?.string().orEmpty()).getJSONObject("data").getString("expoPushToken")
    }
  }

  /** Whether D3 Code dealt with a push. It leaves the ones that bring their own text. */
  fun receive(context: Context, message: RemoteMessage): Boolean {
    if (!isEnabled(context)) return false
    val activity = agentActivity(message.data)
    if (activity != null) {
      if (isFromKnownEnvironment(context, activity)) T3AgentNotifications.receive(context, activity)
      return true
    }
    return message.notification == null &&
      listOf("title", "message", "subtitle").all { message.data[it].isNullOrBlank() }
  }

  fun setEnvironments(context: Context, ids: Set<String>) =
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
      .putStringSet(ENVIRONMENTS, ids).apply()

  private fun isFromKnownEnvironment(context: Context, data: Map<String, String>): Boolean {
    val known = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      .getStringSet(ENVIRONMENTS, null) ?: return true
    return listOf("alert_path", "activity_path")
      .mapNotNull { data[it]?.takeIf { path -> path.startsWith("/threads/") } }
      .all { Uri.parse(it).pathSegments.getOrNull(1) in known }
  }

  /** Expo wraps a push's data as a JSON string under `body`. */
  private fun agentActivity(data: Map<String, String>): Map<String, String>? = try {
    data["body"]?.let(::JSONObject)?.takeIf { it.optString("t3_kind") == "agent_activity" }
      ?.let { json ->
        json.keys().asSequence().filterNot { json.isNull(it) }
          .associateWith { json.get(it).toString() }
      }
  } catch (_: JSONException) {
    null
  }
}
