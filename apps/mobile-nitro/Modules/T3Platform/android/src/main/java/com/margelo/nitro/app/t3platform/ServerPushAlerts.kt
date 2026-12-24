package com.margelo.nitro.app.t3platform

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.content.LocusIdCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import kotlin.math.abs

/** D3 Code fork: what alerts from the user's own servers add to T3 Connect's. */
internal object ServerPushAlerts {
  // The React Native app's channel ids, so an update keeps the loudness the user chose.
  private const val NEEDS_YOU_CHANNEL = "agent-needs-you"
  private const val UPDATES_CHANNEL = "agent-updates"
  private const val BOT_SHORTCUT_PREFIX = "bot:"

  fun channels(activityChannel: String) = listOf(
    NotificationChannel(NEEDS_YOU_CHANNEL, "Needs you", NotificationManager.IMPORTANCE_HIGH),
    NotificationChannel(UPDATES_CHANNEL, "Updates", NotificationManager.IMPORTANCE_DEFAULT),
    NotificationChannel(
      activityChannel,
      "Ongoing agent activity",
      NotificationManager.IMPORTANCE_LOW,
    ),
  )

  fun channel(data: Map<String, String>) =
    if (data["alert_channel"] == UPDATES_CHANNEL) UPDATES_CHANNEL else NEEDS_YOU_CHANNEL

  fun decorate(
    context: Context,
    builder: NotificationCompat.Builder,
    scheme: String,
    data: Map<String, String>,
  ) {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val sentAt = data["updated_at"]?.toLongOrNull() ?: System.currentTimeMillis()
    if (group != null && data["alert_mark_read"] == "1") {
      builder.addAction(markReadAction(context, group, sentAt))
    }
    val face = BotPhotos.find(context, data["alert_avatar"])
      ?: BotFaces.draw(context, data["alert_bot"]) ?: return
    val shortcut = if (group == null) null else publishBotShortcut(context, scheme, data, face)
    if (shortcut == null) {
      builder.setLargeIcon(face)
      return
    }
    val bot = Person.Builder().setKey(shortcut.id).setName(shortcut.shortLabel)
      .setIcon(IconCompat.createWithBitmap(face)).build()
    builder.setCategory(NotificationCompat.CATEGORY_MESSAGE).setShortcutInfo(shortcut).setStyle(
      NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
        .setGroupConversation(false)
        .addMessage(data["alert_body"].orEmpty(), sentAt, bot),
    )
  }

  /** A clear takes the thread's alert time, so a late push never undoes a newer one. */
  fun clearAnswered(context: Context, prefs: SharedPreferences, data: Map<String, String>) {
    val group = data["alert_clear"] ?: return
    if (T3AgentNotifications.advanceThreadAlert(prefs, data + ("alert_group" to group))) {
      T3AgentNotifications.dismissAlert(context, group)
    }
  }

  // The group rides in the data URI, which keeps each thread's PendingIntent distinct.
  private fun markReadAction(context: Context, group: String, readAt: Long) =
    NotificationCompat.Action.Builder(
      0,
      "Mark as read",
      PendingIntent.getBroadcast(
        context,
        0,
        Intent(context, AlertReadReceiver::class.java)
          .setData(Uri.fromParts("t3-alert-read", group, null))
          .putExtra(AlertReadReceiver.READ_AT, readAt),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      ),
    )
      .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
      .setShowsUserInterface(false)
      .build()

  /**
   * Android shows an alert as a chat only with a published shortcut. It is keyed by the Bot, not
   * the thread, so resetting a Bot's conversation keeps one chat.
   */
  private fun publishBotShortcut(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    face: Bitmap,
  ): ShortcutInfoCompat? {
    val botId = data["alert_bot"]?.takeIf { it.isNotBlank() }
    val path = data["alert_path"]?.takeIf { it.startsWith("/threads/") }
    if (Build.VERSION.SDK_INT < 30 || botId == null || path == null) return null
    val id = "$BOT_SHORTCUT_PREFIX$botId"
    val name = data["alert_title"].orEmpty().take(120).ifBlank { "Bot" }
    val icon = IconCompat.createWithBitmap(face)
    val shortcut = ShortcutInfoCompat.Builder(context, id)
      .setShortLabel(name)
      .setIcon(icon)
      .setPerson(Person.Builder().setKey(id).setName(name).setIcon(icon).build())
      .setLongLived(true)
      .setLocusId(LocusIdCompat(id))
      .setIsConversation()
      .setIntent(
        Intent(Intent.ACTION_VIEW, Uri.parse("$scheme:/$path")).setPackage(context.packageName),
      )
      .build()
    val published = runCatching { ShortcutManagerCompat.pushDynamicShortcut(context, shortcut) }
    return shortcut.takeIf { published.getOrDefault(false) }
  }
}

class AlertReadReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val group = intent.data?.schemeSpecificPart ?: return
    AlertReads.mark(context, group, intent.getLongExtra(READ_AT, 0))
  }

  companion object {
    const val READ_AT = "read_at"
  }
}

/**
 * Threads read from an alert, kept until the app tells their server. A read carries the alert's
 * server time, so a skewed phone clock neither leaves this reply unread nor marks a later one read.
 */
internal object AlertReads {
  private const val STORE = "t3-agent-alert-reads"
  private const val READS = "alertReads"
  private const val MAX_READS = 64
  private const val MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000L

  @Volatile var listener: (() -> Unit)? = null

  @Synchronized
  fun mark(context: Context, group: String, readAt: Long) {
    T3AgentNotifications.dismissAlert(context, group)
    save(context, pending(context) - group + (group to readAt))
    listener?.invoke()
  }

  /** Leaves out reads of alerts older than a month: the app can no longer reach their server. */
  @Synchronized
  fun pending(context: Context): Map<String, Long> =
    prefs(context).getString(READS, null)?.lines().orEmpty()
      .mapNotNull { line ->
        val readAt = line.substringBefore('\t').toLongOrNull()
        if (readAt == null || '\t' !in line) null else line.substringAfter('\t') to readAt
      }
      .filter { (_, readAt) -> abs(System.currentTimeMillis() - readAt) <= MAX_AGE_MS }
      .toMap()

  @Synchronized
  fun forget(context: Context, group: String, readAt: Long) {
    val reads = pending(context)
    // A later read of the same thread stays until the app reports it too.
    if (reads[group] == readAt) save(context, reads - group)
  }

  private fun save(context: Context, reads: Map<String, Long>) {
    val lines = reads.entries.toList().takeLast(MAX_READS).map { "${it.value}\t${it.key}" }
    prefs(context).edit().putString(READS, lines.joinToString("\n")).apply()
  }

  private fun prefs(context: Context): SharedPreferences =
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
}
