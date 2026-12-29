package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import kotlin.coroutines.resume
import kotlin.math.max
import kotlinx.coroutines.suspendCancellableCoroutine

class HybridAudioPlayer : HybridAudioPlayerSpec(), Player.Listener {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var player: ExoPlayer? = null
  // Stays true while a clip that has played waits for more audio, as on iOS.
  private var isLoaded = false
  private var errorMessage = ""
  private var listener: Callback<(status: AudioPlayerStatus) -> Unit>? = null

  private val audioManager by lazy {
    AndroidHost.context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  }

  // ExoPlayer's own focus handling asks for a permanent gain, after which other apps stay paused.
  private val focusRequest =
    AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
          .build(),
      )
      .setOnAudioFocusChangeListener(
        { change ->
          if (
            change == AudioManager.AUDIOFOCUS_LOSS ||
              change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
          ) {
            player?.pause()
          }
        },
        mainHandler,
      )
      .build()

  private val ticker =
    object : Runnable {
      override fun run() {
        emitStatus()
        mainHandler.postDelayed(this, 250L)
      }
    }

  @OptIn(UnstableApi::class)
  override fun load(url: String, rate: Double) {
    mainHandler.post {
      cleanup()
      if (url.isBlank()) return@post
      val context = AndroidHost.context
      val http = DefaultHttpDataSource.Factory().setReadTimeoutMs(LIVE_READ_TIMEOUT_MS)
      player =
        ExoPlayer.Builder(context)
          .setMediaSourceFactory(
            DefaultMediaSourceFactory(DefaultDataSource.Factory(context, http)),
          )
          .setHandleAudioBecomingNoisy(true)
          .build()
          .also {
            it.addListener(this)
            it.setPlaybackSpeed(rate.toFloat())
            it.setMediaItem(MediaItem.fromUri(url))
            it.prepare()
          }
      emitStatus()
    }
  }

  override fun play(): Promise<Boolean> =
    Promise.async {
      suspendCancellableCoroutine { continuation ->
        mainHandler.post {
          val current = player
          val granted =
            current != null &&
              audioManager.requestAudioFocus(focusRequest) ==
                AudioManager.AUDIOFOCUS_REQUEST_GRANTED
          if (granted) current?.play()
          continuation.resume(granted)
        }
      }
    }

  override fun pause() {
    mainHandler.post { player?.pause() }
  }

  override fun seek(seconds: Double) {
    mainHandler.post { player?.seekTo(max(0L, (seconds * 1000.0).toLong())) }
  }

  override fun setRate(rate: Double) {
    mainHandler.post { player?.setPlaybackSpeed(rate.toFloat()) }
  }

  override fun release() {
    mainHandler.post { cleanup() }
  }

  override fun setOnStatus(listener: Callback<(status: AudioPlayerStatus) -> Unit>?) {
    mainHandler.post {
      this.listener = listener
      emitStatus()
    }
  }

  override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
    mainHandler.removeCallbacks(ticker)
    if (playWhenReady) mainHandler.postDelayed(ticker, 250L)
    else audioManager.abandonAudioFocusRequest(focusRequest)
  }

  override fun onPlaybackStateChanged(playbackState: Int) {
    isLoaded =
      when (playbackState) {
        Player.STATE_READY,
        Player.STATE_ENDED -> true
        Player.STATE_BUFFERING -> isLoaded
        else -> false
      }
    if (playbackState == Player.STATE_ENDED) player?.pause()
  }

  override fun onPlayerError(error: PlaybackException) {
    errorMessage = "This audio could not be played."
    player?.pause()
  }

  override fun onEvents(player: Player, events: Player.Events) {
    emitStatus()
  }

  private fun emitStatus() {
    val active = listener ?: return
    val current = player
    val state = current?.playbackState ?: Player.STATE_IDLE
    val duration = current?.duration ?: C.TIME_UNSET
    active.callAndForget(
      AudioPlayerStatus(
        isLoaded = isLoaded,
        playing = current?.playWhenReady == true,
        currentTime = (current?.currentPosition ?: 0L) / 1000.0,
        duration = if (duration == C.TIME_UNSET) 0.0 else duration / 1000.0,
        didJustFinish = state == Player.STATE_ENDED,
        error = errorMessage,
      ),
    )
  }

  private fun cleanup() {
    mainHandler.removeCallbacks(ticker)
    audioManager.abandonAudioFocusRequest(focusRequest)
    player?.release()
    player = null
    isLoaded = false
    errorMessage = ""
  }

  companion object : HybridAudioPlayerSpec.Companion {
    // A live stream is silent while the next sentence is being made.
    private const val LIVE_READ_TIMEOUT_MS = 60_000

    override fun constructor() = HybridAudioPlayer()
  }
}
