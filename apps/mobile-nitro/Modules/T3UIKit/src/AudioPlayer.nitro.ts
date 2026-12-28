import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/AudioPlayer";

export interface AudioPlayerStatus {
  readonly isLoaded: boolean;
  /** Playing, or waiting for more audio; false once paused, finished, or interrupted by the phone. */
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  readonly didJustFinish: boolean;
  readonly error: string;
}

/** Lazy native audio player (AVPlayer on iOS, ExoPlayer on Android) for files and live streams. */
@iOS({ language: "swift", implementation: { className: "HybridAudioPlayer" } })
@Android({ language: "kotlin", implementation: { className: "HybridAudioPlayer" } })
export declare class AudioPlayer extends HybridObject {
  public constructor();
  /** iOS plays a live stream only at 1×, so at another `rate` it waits for the whole file. */
  load(url: string, rate: number): void;
  /** Takes the phone's sound from other apps; false when the phone refuses it, as during a call. */
  play(): Promise<boolean>;
  pause(): void;
  seek(seconds: number): void;
  setRate(rate: number): void;
  release(): void;
  setOnStatus(listener: ((status: AudioPlayerStatus) => void) | undefined): void;
}
