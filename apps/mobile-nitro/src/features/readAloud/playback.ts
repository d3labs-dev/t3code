import {
  createEnvironmentReadAloud,
  createReadAloudController,
} from "@t3tools/client-runtime/read-aloud";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { holdScreenAwake } from "../../platform/keepAwake.ts";
import { voiceModeOutlivesApp } from "../../platform/voiceModeService.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { runSpeech } from "../../state/voice.ts";
import { type AudioPlayerStatus, createAudioPlayer } from "../../ui/AudioPlayer.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";

const changesLiveRate = Platform.OS === "android";
const IOS_FASTER_CHUNK_SIZE = 200;

const environmentReadAloud = createEnvironmentReadAloud({
  connection: (environmentId) =>
    Option.getOrNull(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
    ),
  run: runSpeech,
});

/** Loads the chosen voice, or keeps it loaded. */
export const warmReadAloud = environmentReadAloud.warm;

const mustBeSilent = () => currentAppState() === "background" && !voiceModeOutlivesApp();

function microphoneIsOpen() {
  const { phase } = globalVoiceSession.getSnapshot().state;
  return phase === "preparing" || phase === "recording";
}

/**
 * The app's one voice. `start` settles when the reply was read to its end, was stopped, or failed;
 * `getSnapshot().status` is `error` only for the last.
 */
export const readAloudController = createReadAloudController(
  async (text, settings, signal, from) => {
    const speech = await environmentReadAloud.start(text, settings, signal, from);
    const player = createAudioPlayer();
    let status: AudioPlayerStatus | null = null;
    // Set while the player should sound, so a pause the phone made is told from one made here.
    let sounding = false;
    const setSounding = (next: boolean) => {
      if (sounding === next) return;
      sounding = next;
      holdScreenAwake("reading", next);
    };
    const pause = () => {
      setSounding(false);
      player.pause();
    };
    const pauseReading = () => readAloudController.pause();
    const stopWatchingApp = onAppStateChange(() => {
      if (mustBeSilent()) pauseReading();
    });
    const stopWatchingMicrophone = globalVoiceSession.subscribe(() => {
      if (sounding && microphoneIsOpen()) pauseReading();
    });
    const words = changesLiveRate
      ? null
      : speech.timedWords(
          () => ({
            seconds: status?.currentTime ?? 0,
            rate: speech.rate(settings.speed),
            playing: status?.playing ?? false,
          }),
          false,
        );
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve, reject) => {
      done = resolve;
      player.setOnStatus((next) => {
        status = next;
        words?.refresh();
        if (next.error) {
          reject(new Error(m(msg("Could not play the generated speech."))));
        } else if (next.didJustFinish) {
          resolve();
        } else if (sounding && !next.playing) {
          setSounding(false);
          pauseReading();
        }
      });
    });
    // Resuming keeps the reader's place when the sound is taken, so only a first play fails.
    let heard = false;
    const requestSound = async () => {
      if (microphoneIsOpen()) return m(msg("Finish recording before reading aloud."));
      if (!mustBeSilent() && (await player.play())) return null;
      return m(
        status?.error
          ? msg("Could not play the generated speech.")
          : msg("A call or another app is using the sound. Try again when it ends."),
      );
    };
    player.load(speech.url, speech.rate(settings.speed));
    return {
      play: async () => {
        const refusal = await requestSound();
        if (refusal === null) {
          heard = true;
          setSounding(true);
        } else if (heard || mustBeSilent()) {
          pauseReading();
        } else {
          throw new Error(refusal);
        }
      },
      pause,
      stop: () => {
        pause();
        words?.stop();
        stopWatchingApp();
        stopWatchingMicrophone();
        player.setOnStatus(undefined);
        player.release();
        done();
      },
      finished,
      ...(words === null
        ? { setSpeed: (speed: number) => player.setRate(speech.rate(speed)) }
        : { words: words.subscribe }),
    };
  },
  async () => m,
  undefined,
  {
    bufferedChunkSize: async (settings, signal) =>
      !changesLiveRate && (await environmentReadAloud.usesPlayerSpeed(settings, signal))
        ? IOS_FASTER_CHUNK_SIZE
        : undefined,
  },
);
