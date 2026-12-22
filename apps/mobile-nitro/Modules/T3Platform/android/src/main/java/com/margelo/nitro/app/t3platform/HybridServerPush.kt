package com.margelo.nitro.app.t3platform

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost

class HybridServerPush : HybridServerPushSpec() {
  override fun isEnabled(): Boolean = ServerPush.isEnabled(AndroidHost.context)

  override fun expoPushToken(deviceId: String): Promise<String> =
    Promise.async { ServerPush.expoPushToken(AndroidHost.context, deviceId) }

  override fun setPushTokenListener(listener: Callback<() -> Unit>?) {
    ServerPush.tokenListener = listener?.let { { it.callAndForget() } }
  }

  override fun setEnvironments(environmentIds: Array<String>) =
    ServerPush.setEnvironments(AndroidHost.context, environmentIds.toSet())

  override fun saveBotAvatar(reference: String, dataUrl: String): Promise<Unit> =
    Promise.async { BotPhotos.save(AndroidHost.context, reference, dataUrl) }

  override fun saveBotFaces(facesJson: String) = BotFaces.save(AndroidHost.context, facesJson)

  override fun pendingAlertReads(): Array<AlertRead> =
    AlertReads.pending(AndroidHost.context)
      .map { (group, readAt) -> AlertRead(group, readAt.toDouble()) }.toTypedArray()

  override fun forgetAlertRead(read: AlertRead) =
    AlertReads.forget(AndroidHost.context, read.group, read.readAt.toLong())

  override fun setAlertReadListener(listener: Callback<() -> Unit>?) {
    AlertReads.listener = listener?.let { { it.callAndForget() } }
  }

  companion object : HybridServerPushSpec.Companion {
    override fun constructor() = HybridServerPush()
  }
}
