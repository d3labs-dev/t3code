package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    AsyncFunction("saveBotAvatar") { reference: String, dataUrl: String ->
      appContext.reactContext?.let { AgentNotifications.saveBotAvatar(it, reference, dataUrl) }
    }

    Function("saveBotFaces") { facesJson: String ->
      appContext.reactContext?.let { BotFaces.save(it, facesJson) }
    }

    Events("onAlertRead")

    OnStartObserving("onAlertRead") {
      AgentNotifications.readListener = { sendEvent("onAlertRead") }
    }

    OnStopObserving("onAlertRead") {
      AgentNotifications.readListener = null
    }

    Function("pendingAlertReads") {
      appContext.reactContext?.let { context ->
        AgentNotifications.pendingReads(context).map { (group, readAt) ->
          mapOf("group" to group, "readAt" to readAt.toDouble())
        }
      }.orEmpty()
    }

    Function("forgetAlertRead") { group: String, readAt: Double ->
      appContext.reactContext?.let { AgentNotifications.forgetRead(it, group, readAt.toLong()) }
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
