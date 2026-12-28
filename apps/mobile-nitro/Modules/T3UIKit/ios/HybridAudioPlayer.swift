internal import AVFoundation
internal import CoreMedia
internal import Foundation
internal import NitroModules

final class HybridAudioPlayer: HybridAudioPlayerSpec {
  private var player: AVPlayer?
  private var timeObserver: Any?
  private var statusObservation: NSKeyValueObservation?
  private var rateObservation: NSKeyValueObservation?
  private var endObserver: NSObjectProtocol?
  private var listener: (any Callback<(AudioPlayerStatus), Void>)?
  private var didJustFinish = false
  private var errorMessage = ""
  private var rate: Float = 1
  private var download: Task<Void, Never>?
  private var downloadedFile: URL?

  deinit {
    cleanup()
  }

  func load(url: String, rate: Double) throws {
    DispatchQueue.main.async { [weak self] in
      self?.loadOnMain(url, rate: Float(rate))
    }
  }

  func play() throws -> any Promise<Bool> {
    return .async { @MainActor [weak self] in
      await self?.download?.value
      guard let self, let player = self.player else { return false }
      let session = AVAudioSession.sharedInstance()
      do {
        try session.setCategory(.playback, mode: .default)
        try session.setActive(true)
      } catch {
        return false
      }
      self.didJustFinish = false
      player.rate = self.rate
      self.emitStatus()
      return true
    }
  }

  func setRate(rate: Double) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.rate = Float(rate)
      if let player = self.player, player.timeControlStatus != .paused {
        player.rate = self.rate
      }
    }
  }

  func pause() throws {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else { return }
      player.pause()
      self.emitStatus()
    }
  }

  func seek(seconds: Double) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self, let player = self.player else { return }
      self.didJustFinish = false
      let target = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
      player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
        DispatchQueue.main.async { self?.emitStatus() }
      }
    }
  }

  func release() throws {
    DispatchQueue.main.async { [weak self] in
      self?.cleanup()
    }
  }

  func setOnStatus(listener: (any Callback<(AudioPlayerStatus), Void>)?) throws {
    DispatchQueue.main.async { [weak self] in
      self?.listener = listener
      self?.emitStatus()
    }
  }

  private func loadOnMain(_ urlString: String, rate: Float) {
    cleanup()
    self.rate = rate
    guard !urlString.isEmpty, let url = URL(string: urlString) else { return }
    guard rate != 1, !url.isFileURL else { return open(url) }
    // AVPlayer ignores a rate on a stream of unknown length.
    download = Task { @MainActor [weak self] in
      do {
        let (temporary, _) = try await URLSession.shared.download(from: url)
        let file = temporary.deletingPathExtension().appendingPathExtension("mp3")
        try FileManager.default.moveItem(at: temporary, to: file)
        guard let self, !Task.isCancelled else {
          try? FileManager.default.removeItem(at: file)
          return
        }
        self.downloadedFile = file
        self.open(file)
      } catch {
        guard let self, !Task.isCancelled else { return }
        self.errorMessage = error.localizedDescription
        self.emitStatus()
      }
    }
  }

  private func open(_ url: URL) {
    let item = AVPlayerItem(url: url)
    let newPlayer = AVPlayer(playerItem: item)
    player = newPlayer

    statusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        if item.status == .failed {
          self.errorMessage = item.error?.localizedDescription ?? "This audio could not be played."
        }
        self.emitStatus()
      }
    }

    let owner = ObjectIdentifier(self)
    rateObservation = newPlayer.observe(\.timeControlStatus, options: [.new]) { [weak self] player, _ in
      if player.timeControlStatus != .waitingToPlayAtSpecifiedRate {
        PlaybackAudioSession.setPlaying(player.timeControlStatus == .playing, owner: owner)
      }
      DispatchQueue.main.async { self?.emitStatus() }
    }

    let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
    timeObserver = newPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) {
      [weak self] _ in
      self?.emitStatus()
    }

    endObserver = NotificationCenter.default.addObserver(
      forName: .AVPlayerItemDidPlayToEndTime,
      object: item,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.didJustFinish = true
      self.player?.pause()
      self.emitStatus()
    }

    emitStatus()
  }

  private func emitStatus() {
    guard let listener else { return }
    let item = player?.currentItem
    let isLoaded = item?.status == .readyToPlay
    let playing = player.map { $0.timeControlStatus != .paused } ?? false
    let current = player?.currentTime().seconds ?? 0
    let duration = item?.duration.seconds ?? 0
    listener.callAndForget(
      AudioPlayerStatus(
        isLoaded: isLoaded,
        playing: playing,
        currentTime: current.isFinite && current >= 0 ? current : 0,
        duration: duration.isFinite && duration > 0 ? duration : 0,
        didJustFinish: didJustFinish,
        error: errorMessage
      ))
  }

  private func cleanup() {
    download?.cancel()
    download = nil
    if let downloadedFile { try? FileManager.default.removeItem(at: downloadedFile) }
    downloadedFile = nil
    if let timeObserver, let player {
      player.removeTimeObserver(timeObserver)
    }
    timeObserver = nil
    statusObservation?.invalidate()
    statusObservation = nil
    rateObservation?.invalidate()
    rateObservation = nil
    if let endObserver {
      NotificationCenter.default.removeObserver(endObserver)
      self.endObserver = nil
    }
    player?.pause()
    player = nil
    PlaybackAudioSession.setPlaying(false, owner: ObjectIdentifier(self))
    didJustFinish = false
    errorMessage = ""
  }
}
