package expo.modules.t3agentnotifications

import android.app.NotificationChannel
import android.app.Notification
import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.net.Uri
import android.os.Build
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.LocusIdCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import java.io.File
import java.security.MessageDigest
import kotlin.math.abs

class AgentMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    if (remoteMessage.data["t3_kind"] == "agent_activity") {
      AgentNotifications.receive(this, remoteMessage.data)
    } else {
      val expoData = expoPushAgentActivity(remoteMessage.data)
      if (expoData != null) {
        AgentNotifications.receive(this, expoData)
      } else {
        super.onMessageReceived(remoteMessage)
      }
    }
  }
}

class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.dismiss(context)
  }
}

class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.expire(context)
  }
}

internal const val READ_AT = "read_at"

class AgentAlertReadReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val group = intent.data?.schemeSpecificPart ?: return
    AgentNotifications.markRead(context, group, intent.getLongExtra(READ_AT, 0))
  }
}

/** Handles data pushes natively so delivery does not depend on a running JS bridge. */
object AgentNotifications {
  private const val STORE = "t3-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  // Android freezes a channel's importance once created, so a new loudness needs a new id.
  private const val NEEDS_YOU_CHANNEL = "agent-needs-you"
  private const val UPDATES_CHANNEL = "agent-updates"
  private const val RETIRED_ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "t3-agent-activity"
  private const val ALERT_TAG = "t3-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val ACTIVITY_ID = 73001
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L
  private const val MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L
  // Reads belong to an environment's thread, not to push registration, so clear() keeps them.
  private const val READS_STORE = "t3-agent-alert-reads"
  private const val ALERT_READS = "alertReads"
  private const val MAX_ALERT_READS = 64
  private const val BOT_AVATAR_DIR = "bot-avatars"
  private const val MAX_BOT_AVATARS = 64

  // expo-quick-actions owns this app's other dynamic shortcuts.
  private const val BOT_SHORTCUT_PREFIX = "bot:"
  private val BOT_AVATAR_REFERENCE = Regex("^avatar:([0-9a-f]{64})\\.(?:webp|png|jpeg|gif)$")

  /** Keeps a Bot portrait the app already shows, so an alert naming it can use it offline. */
  fun saveBotAvatar(context: Context, reference: String, dataUrl: String) {
    val file = botAvatarFile(context, reference) ?: return
    if (file.exists()) return
    val bytes = try {
      Base64.decode(dataUrl.substringAfter("base64,", ""), Base64.DEFAULT)
    } catch (_: IllegalArgumentException) {
      return
    }
    if (bytes.isEmpty()) return
    file.parentFile?.mkdirs()
    val partial = File(file.parentFile, "${file.name}.partial")
    partial.writeBytes(bytes)
    partial.renameTo(file)
    file.parentFile?.listFiles()?.sortedByDescending { it.lastModified() }
      ?.drop(MAX_BOT_AVATARS)?.forEach { it.delete() }
  }

  private fun botAvatarFile(context: Context, reference: String?): File? {
    val sha = reference?.let { BOT_AVATAR_REFERENCE.matchEntire(it) }?.groupValues?.get(1)
      ?: return null
    return File(File(context.filesDir, BOT_AVATAR_DIR), sha)
  }

  private fun botAvatar(context: Context, reference: String?): Bitmap? =
    botAvatarFile(context, reference)?.takeIf { it.exists() }?.let {
      BitmapFactory.decodeFile(it.path)
    }

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    // JS identity is empty on a cold start. Compare the durable identity here
    // so reopening preserves cards, dismissal and replay history for this user.
    if (prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit().putString(
      "deviceId",
      deviceId
    ).putString("userId", userId).putString("scheme", scheme)
      .putBoolean("enabled", true).putBoolean("ongoing", ongoingEnabled).apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context)
    channels(context)
  }

  @Synchronized
  fun clear(context: Context) {
    cancelActivity(context)
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().clear().apply()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == ACTIVITY_TAG || it.tag == ALERT_TAG ||
        it.tag?.startsWith(ALERT_THREAD_TAG) == true ||
        it.tag?.startsWith("$ALERT_TAG-summary:") == true
    }
      .forEach { manager.cancel(it.tag, it.id) }
    val botShortcuts = ShortcutManagerCompat.getShortcuts(
      context,
      ShortcutManagerCompat.FLAG_MATCH_DYNAMIC or ShortcutManagerCompat.FLAG_MATCH_CACHED
    ).map { it.id }.filter { it.startsWith(BOT_SHORTCUT_PREFIX) }
    ShortcutManagerCompat.removeLongLivedShortcuts(context, botShortcuts)
  }

  @Volatile private var threadOnScreen: String? = null

  @Volatile var readListener: (() -> Unit)? = null

  /**
   * Dismisses a thread's alert and keeps it read until the app tells its server. The read is
   * stamped with the alert's server time, as opening a thread sends the server's own time, so a
   * skewed phone clock neither leaves this reply unread nor marks a later one read.
   */
  @Synchronized
  fun markRead(context: Context, group: String, readAt: Long) {
    manager(context).cancel("$ALERT_THREAD_TAG$group", 0)
    val prefs = context.getSharedPreferences(READS_STORE, Context.MODE_PRIVATE)
    saveReads(prefs, pendingReads(prefs, System.currentTimeMillis()) - group + (group to readAt))
    readListener?.invoke()
  }

  /** Thread groups read from an alert that the app has not yet reported, with when. */
  @Synchronized
  fun pendingReads(context: Context, now: Long = System.currentTimeMillis()): Map<String, Long> =
    pendingReads(context.getSharedPreferences(READS_STORE, Context.MODE_PRIVATE), now)

  @Synchronized
  fun forgetRead(context: Context, group: String, readAt: Long) {
    val prefs = context.getSharedPreferences(READS_STORE, Context.MODE_PRIVATE)
    val reads = pendingReads(prefs, System.currentTimeMillis())
    // A later read of the same thread stays until the app reports it too.
    if (reads[group] == readAt) saveReads(prefs, reads - group)
  }

  // A read the app could not report within a day is about a thread it can no longer reach. Reads
  // carry server time, so the window spans both ways for a phone whose clock runs behind.
  private fun pendingReads(prefs: SharedPreferences, now: Long): Map<String, Long> =
    prefs.getString(ALERT_READS, null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { group -> parts[0].toLongOrNull()?.let { group to it } }
      }
      .filter { (_, at) -> abs(now - at) <= MAX_LIFETIME_MS }
      .toMap()

  private fun saveReads(prefs: SharedPreferences, reads: Map<String, Long>) {
    val kept = reads.entries.toList().takeLast(MAX_ALERT_READS)
    prefs.edit().putString(ALERT_READS, kept.joinToString("\n") { "${it.value}\t${it.key}" })
      .apply()
  }

  fun setThreadOnScreen(path: String?) {
    threadOnScreen = path
  }

  @Synchronized
  fun dismiss(context: Context) {
    context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).edit().putBoolean("dismissed", true).apply()
    cancelActivity(context)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).getLong("expiresAt", 0)
    // An already-dispatched alarm must not remove a newer run's card.
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context)
  }

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = prefs.getString("deviceId", null)
    val userId = prefs.getString("userId", null)
    val registered = prefs.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = prefs.getString("scheme", "t3code") ?: "t3code"
      val alerted = showAlert(context, prefs, scheme, data)
      updateActivity(context, prefs, data, updatedAt, alerted)
    }
  }

  // The relay sends this hash instead of the account id, which FCM would see.
  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>
  ): Boolean {
    // Queue retries carry the same alert id. Keep a bounded history even when
    // notification A is retried after notification B has already arrived.
    val alertId = data["alert_id"]
    val seen = prefs.getString("seenAlertsOrdered", null)?.split('\n')
      ?: prefs.getStringSet("seenAlerts", emptySet()).orEmpty().toList()
    if (alertId != null && alertId !in seen) {
      // Consume suppressed alerts so retries cannot resurface them later.
      val resumed = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(
        Lifecycle.State.RESUMED
      )
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val current = advanceThreadAlert(prefs, data)
      if (!onScreen && current) {
        postAlert(context, scheme, data, alertId)
      }
      prefs.edit().remove("seenAlerts").putString(
        "seenAlertsOrdered",
        (seen.takeLast(63) + alertId).joinToString("\n")
      ).apply()
      // Android drops posts to a blocked channel, so that alert shows nothing.
      return !onScreen && current && (
        Build.VERSION.SDK_INT < 26 ||
          manager(context).getNotificationChannel(alertChannel(data))?.importance !=
          NotificationManager.IMPORTANCE_NONE
        )
    }
    return false
  }

  private fun postAlert(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    alertId: String
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    // Grouped alerts list up to five 120-character thread titles.
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    // alert_id is unique per turn; keying on the thread makes its next alert replace this one.
    // The tag carries the whole group, since distinct groups can share a String hash.
    val tag = threadGroup?.let { "$ALERT_THREAD_TAG$it" } ?: ALERT_TAG
    val id = if (threadGroup != null) 0 else alertId.hashCode()
    val group = threadGroup ?: ALERT_TAG
    val avatar = botAvatar(context, data["alert_avatar"])
      ?: BotFaces.draw(context, data["alert_bot"])
    val builder = base(context, alertChannel(data))
      .setContentTitle(title).setContentText(body)
      .setAutoCancel(true)
      .setGroup(group)
      .setContentIntent(
        contentIntent(context, scheme, data["alert_path"], (threadGroup ?: alertId).hashCode()),
      )
    val conversation = if (threadGroup != null && avatar != null) {
      botConversation(context, scheme, data, title, avatar)
    } else {
      null
    }
    if (conversation == null) {
      builder.setStyle(NotificationCompat.BigTextStyle().bigText(body)).setLargeIcon(avatar)
    } else {
      val (shortcut, bot) = conversation
      val sentAt = data["updated_at"]?.toLongOrNull() ?: System.currentTimeMillis()
      builder.setCategory(NotificationCompat.CATEGORY_MESSAGE).setShortcutInfo(shortcut).setStyle(
        NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
          .setGroupConversation(false)
          .addMessage(body, sentAt, bot),
      )
    }
    if (threadGroup != null && data["alert_mark_read"] == "1") {
      val readAt = data["updated_at"]?.toLongOrNull() ?: System.currentTimeMillis()
      builder.addAction(markReadAction(context, threadGroup, readAt))
    }
    manager(context).notify(tag, id, builder.build())
    postGroupSummary(context, scheme, group, data)
  }

  // The group rides in the data URI, which keeps each thread's PendingIntent distinct.
  private fun markReadAction(
    context: Context,
    group: String,
    readAt: Long
  ): NotificationCompat.Action {
    val intent = PendingIntent.getBroadcast(
      context,
      0,
      Intent(context, AgentAlertReadReceiver::class.java)
        .setData(Uri.fromParts("t3-alert-read", group, null))
        .putExtra(READ_AT, readAt),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    return NotificationCompat.Action.Builder(0, "Mark as read", intent)
      .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
      .setShowsUserInterface(false)
      .build()
  }

  /**
   * Publishes the Bot's conversation shortcut, which Android requires before it shows an alert as
   * a chat. Keyed by the Bot, not the thread, so resetting its conversation keeps one chat.
   */
  private fun botConversation(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    name: String,
    avatar: Bitmap
  ): Pair<ShortcutInfoCompat, Person>? {
    val botId = data["alert_bot"]?.takeIf { it.isNotBlank() }
    val intent = threadIntent(context, scheme, data["alert_path"])
    if (Build.VERSION.SDK_INT < 30 || botId == null || intent == null) return null
    val shortcutId = "$BOT_SHORTCUT_PREFIX$botId"
    val label = name.ifBlank { "Bot" }
    val icon = IconCompat.createWithBitmap(circleCrop(avatar))
    val bot = Person.Builder().setKey(shortcutId).setName(label).setIcon(icon).build()
    val shortcut = ShortcutInfoCompat.Builder(context, shortcutId)
      .setShortLabel(label)
      .setIcon(icon)
      .setPerson(bot)
      .setLongLived(true)
      .setLocusId(LocusIdCompat(shortcutId))
      .setIsConversation()
      .setIntent(intent)
      .build()
    val published = try {
      ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)
    } catch (_: IllegalArgumentException) {
      false
    } catch (_: IllegalStateException) {
      false
    }
    return if (published) shortcut to bot else null
  }

  // One UI and older Android shades draw a conversation's shortcut icon unclipped, so a square
  // portrait shows as a square unless the circle is in the bitmap itself.
  private fun circleCrop(avatar: Bitmap): Bitmap {
    val side = minOf(avatar.width, avatar.height)
    val crop = Matrix().apply {
      setTranslate((side - avatar.width) / 2f, (side - avatar.height) / 2f)
    }
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      shader = BitmapShader(avatar, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
        .apply { setLocalMatrix(crop) }
    }
    return Bitmap.createBitmap(side, side, Bitmap.Config.ARGB_8888).also {
      Canvas(it).drawCircle(side / 2f, side / 2f, side / 2f, paint)
    }
  }

  // updated_at is when the relay read the thread's current state, so unlike the turn's own
  // time it never moves backward: a push stamped earlier than the thread's last alert is late.
  private fun advanceThreadAlert(prefs: SharedPreferences, data: Map<String, String>): Boolean {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val at = data["updated_at"]?.toLongOrNull()
    if (group == null || at == null) return true
    val times = prefs.getString("threadAlertTimes", null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
      }
      .toMap()
    val late = at < (times[group] ?: Long.MIN_VALUE)
    if (!late) {
      val kept = (times - group).entries.toList().takeLast(63).map { "${it.value}\t${it.key}" }
      prefs.edit().putString("threadAlertTimes", (kept + "$at\t$group").joinToString("\n")).apply()
    }
    return !late
  }

  private fun postGroupSummary(
    context: Context,
    scheme: String,
    group: String,
    data: Map<String, String>
  ) {
    val children = manager(context).activeNotifications.filter {
      it.tag == ALERT_TAG && it.notification.group == group
    }
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
    }
    val summary = base(context, alertChannel(data))
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], 0))
      .build()
    manager(context).notify("$ALERT_TAG-summary:$group", 0, summary)
  }

  /**
   * Renders a relay-shaped payload without the registration, freshness and
   * foreground checks, for the showcase capture's staged notifications.
   */
  @Synchronized
  fun showcase(context: Context, scheme: String, data: Map<String, String>) {
    channels(context)
    data["alert_id"]?.let { postAlert(context, scheme, data, it) }
    showActivity(context, scheme, data, data["active"] == "true", RUNNING_LIFETIME_MS)
  }

  private fun updateActivity(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean
  ) {
    val terminal = singleTerminal(data)
    // Only a one-row card on the alert's own thread is known to show nothing more
    // than the alert. Grouped alerts and cards with other rows stay visible.
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(prefs, covered, updatedAt)
    if (updatedAt < prefs.getLong("lastUpdate", 0)) {
      // A newer replay of this same finish may already show the card.
      if (isCovered(prefs, prefs.getString("lastTerminal", null))) cancelActivity(context)
      return
    }
    prefs.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    // Use absolute state expiry: a replay must not extend a finished card or
    // make an abandoned host look active indefinitely. Older relays omit it.
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(MAX_LIFETIME_MS)
    val wasActive = prefs.getBoolean("lastActive", false)
    prefs.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !prefs.getBoolean("ongoing", false)) {
      cancelActivity(context)
      prefs.edit().putBoolean("dismissed", false).apply()
      return
    }
    // Dismissing a run includes its finished card. A new run, or toggling
    // activity off/on, arms it again; terminal replays stay dismissed.
    if (active && !wasActive) prefs.edit().putBoolean("dismissed", false).apply()
    if (prefs.getBoolean("dismissed", false) || isCovered(prefs, terminal)) {
      cancelActivity(context)
    } else {
      val scheme = prefs.getString("scheme", "t3code") ?: "t3code"
      showActivity(context, scheme, data, active, remainingMs)
    }
  }

  /** Identifies a finished one-thread card by its path, phase and absolute expiry. */
  private fun singleTerminal(data: Map<String, String>): String? {
    val phase = data["activity_phase"]
    val finished = phase == "completed" || phase == "failed"
    val single = data.containsKey("activity_line_0") && !data.containsKey("activity_line_1")
    val expiresAt = data["activity_expires_at"]
    return "${data["activity_path"]}\n$phase\n$expiresAt"
      .takeIf { finished && single && expiresAt != null }
  }

  private fun isCovered(prefs: SharedPreferences, terminal: String?) =
    terminal != null && terminal == prefs.getString("coveredTerminal", null)

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showActivity(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      ACTIVITY_ID,
      Intent(context, AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], ACTIVITY_ID)
    // Retained results still need Android's ongoing flag to remain promoted.
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(remainingMs)
      // Live Updates must remain uncolorized to qualify for promotion.
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(ACTIVITY_TAG, ACTIVITY_ID, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      // Notification timeouts were added in API 26. One inexact alarm also
      // expires cards on Android 7, including when the app process has exited.
      // No exact-alarm permission, foreground service or periodic work needed.
      val expiresAt = System.currentTimeMillis() + remainingMs
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        .putLong("expiresAt", expiresAt).apply()
      context.getSystemService(
        AlarmManager::class.java
      ).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, expiresAt, expiryIntent(context))
    }
  }

  private fun expiryIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context,
    ACTIVITY_ID,
    Intent(context, AgentActivityExpiryReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )

  private fun cancelActivity(context: Context) {
    manager(context).cancel(ACTIVITY_TAG, ACTIVITY_ID)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context))
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().remove("expiresAt").apply()
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannels(
        listOf(
          NotificationChannel(NEEDS_YOU_CHANNEL, "Needs you", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(UPDATES_CHANNEL, "Updates", NotificationManager.IMPORTANCE_DEFAULT),
          NotificationChannel(
            ACTIVITY_CHANNEL,
            "Ongoing agent activity",
            NotificationManager.IMPORTANCE_LOW
          ),
        )
      )
      manager(context).deleteNotificationChannel(RETIRED_ALERT_CHANNEL)
    }
  }

  private fun alertChannel(data: Map<String, String>) =
    if (data["alert_channel"] == UPDATES_CHANNEL) UPDATES_CHANNEL else NEEDS_YOU_CHANNEL

  private fun base(context: Context, channel: String): NotificationCompat.Builder =
    NotificationCompat.Builder(context, channel)
      .setPriority(
        when (channel) {
          NEEDS_YOU_CHANNEL -> NotificationCompat.PRIORITY_HIGH
          UPDATES_CHANNEL -> NotificationCompat.PRIORITY_DEFAULT
          else -> NotificationCompat.PRIORITY_LOW
        }
      )
      .setDefaults(if (channel == ACTIVITY_CHANNEL) 0 else Notification.DEFAULT_ALL)
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setShowWhen(false)

  private fun threadIntent(context: Context, scheme: String, path: String?): Intent? {
    val threadPath = path?.takeIf { it.startsWith("/threads/") }
    val route = threadPath?.takeUnless { it.contains('?') || it.contains('#') } ?: "/"
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    return intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse("$scheme:/$route"))
      .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
  }

  private fun contentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int
  ): PendingIntent? {
    val intent = threadIntent(context, scheme, path) ?: return null
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}
