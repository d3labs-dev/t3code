package com.margelo.nitro.app.t3voice

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost

class HybridVoiceModeService : HybridVoiceModeServiceSpec() {
  override fun show(notification: VoiceModeNotification): Boolean =
    VoiceModeForegroundService.show(AndroidHost.activity, notification)

  override fun stop(farewell: VoiceModeNotification?) =
    VoiceModeForegroundService.stop(AndroidHost.context, farewell)

  override fun setOnEnd(listener: Callback<() -> Unit>?) {
    VoiceModeForegroundService.onEnd = listener?.let { { it.callAndForget() } }
  }

  companion object : HybridVoiceModeServiceSpec.Companion {
    override fun constructor() = HybridVoiceModeService()
  }
}
