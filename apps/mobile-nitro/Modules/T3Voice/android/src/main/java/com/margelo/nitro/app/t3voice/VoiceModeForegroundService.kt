package com.margelo.nitro.app.t3voice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.PowerManager
import android.os.Process
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider

/**
 * D3 Code fork: Android gives an app out of sight the microphone, the network and time to run only
 * beside a service like this one, started while the app was on screen. Used on the main thread.
 */
class VoiceModeForegroundService : Service() {
  private lateinit var wakeLock: PowerManager.WakeLock

  override fun onBind(intent: Intent?) = null

  override fun onCreate() {
    super.onCreate()
    wakeLock = getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "t3:voice-mode")
      .apply { acquire() }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val notification = shown
    if (notification == null) {
      stopSelf()
    } else if (intent?.action == ACTION_END) {
      onEnd?.invoke()
    } else {
      val types =
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) 0
        else ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
      ServiceCompat.startForeground(this, NOTIFICATION_ID, ongoing(this, notification), types)
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    wakeLock.release()
    super.onDestroy()
  }

  /**
   * Cleared with the app's JavaScript, as when the app is closed from the recent apps list. The
   * service would keep the process alive, and with it a microphone and a voice nobody controls.
   */
  class AppLifetime : ViewModel() {
    override fun onCleared() {
      val context = running ?: return
      stop(context, null)
      Process.killProcess(Process.myPid())
    }
  }

  companion object {
    private const val CHANNEL = "voice-mode"
    private const val NOTIFICATION_ID = 73002
    private const val FAREWELL_ID = 73003
    private const val ACTION_END = "com.margelo.nitro.app.t3voice.END"

    private var shown: VoiceModeNotification? = null
    private var running: Context? = null
    internal var onEnd: (() -> Unit)? = null

    internal fun show(activity: FragmentActivity, notification: VoiceModeNotification): Boolean {
      val context = activity.applicationContext
      val first = shown == null
      shown = notification
      if (!first) {
        manager(context).notify(NOTIFICATION_ID, ongoing(context, notification))
        return true
      }
      manager(context).cancel(FAREWELL_ID)
      manager(context).createNotificationChannel(
        NotificationChannel(CHANNEL, "Voice mode", NotificationManager.IMPORTANCE_DEFAULT).apply {
          setSound(null, null)
          enableVibration(false)
        },
      )
      if (context.startService(Intent(context, VoiceModeForegroundService::class.java)) == null) {
        shown = null
        return false
      }
      running = context
      ViewModelProvider(activity)[AppLifetime::class.java]
      return true
    }

    internal fun stop(context: Context, farewell: VoiceModeNotification?) {
      shown = null
      running = null
      context.stopService(Intent(context, VoiceModeForegroundService::class.java))
      manager(context).cancel(NOTIFICATION_ID)
      if (farewell != null) {
        manager(context).notify(FAREWELL_ID, base(context, farewell).setAutoCancel(true).build())
      }
    }

    private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

    private fun ongoing(context: Context, notification: VoiceModeNotification): Notification {
      val end = PendingIntent.getService(
        context,
        0,
        Intent(context, VoiceModeForegroundService::class.java).setAction(ACTION_END),
        PendingIntent.FLAG_IMMUTABLE,
      )
      return base(context, notification)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .addAction(0, notification.endLabel, end)
        .build()
    }

    /** Leaving the chat ends voice mode, so returning to the app as it was opens that chat. */
    private fun base(context: Context, notification: VoiceModeNotification): NotificationCompat.Builder {
      val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
        PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE)
      }
      val mark =
        context.resources.getIdentifier("agent_activity_mark", "drawable", context.packageName)
      return NotificationCompat.Builder(context, CHANNEL)
        .setSmallIcon(if (mark != 0) mark else context.applicationInfo.icon)
        .setContentTitle(notification.title)
        .setContentText(notification.text)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setShowWhen(false)
        .setContentIntent(open)
    }
  }
}
