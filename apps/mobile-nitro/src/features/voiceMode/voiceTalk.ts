import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createVoiceTalkSession,
  type MicMode,
  voiceActivityLevel,
  type VoiceTalkNotice,
  type VoiceTalkView,
} from "@t3tools/client-runtime/voice-bar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { holdScreenAwake } from "../../platform/keepAwake.ts";
import { voiceModeOutlivesApp } from "../../platform/voiceModeService.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import {
  getNativeVoice,
  prewarmVoiceDestination,
  voiceGrantAtom,
  voicePrewarmConnectionAtom,
  voiceRouteAtom,
} from "../../state/voice.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { readAloudController, warmReadAloud } from "../readAloud/playback.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { showVoiceModeNotification } from "./voiceModeNotification.ts";

// The phone gives the sound back a moment after it reports the end of a call.
const AFTER_CALL_MS = 1_000;
let callSeenAt = Number.NEGATIVE_INFINITY;

/** Whether the thread's computer and those that listen and speak are all connected. */
const voiceModeConnectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(voiceRouteAtom)?.transcriber !== null &&
      [environmentId, get(preferencesAtom).readAloud.environmentId].every(
        (id) =>
          id === null ||
          get(environmentPresentations.presentationAtom(id))?.connection.phase === "connected",
      ),
  ).pipe(Atom.withLabel(`nitro:voice-mode-connected:${environmentId}`)),
);

const voiceModeUse = Symbol("voice-mode");
const voiceModeEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    [
      environmentId,
      get(preferencesAtom).readAloud.environmentId,
      get(voiceGrantAtom)?.destination.environmentId,
    ].filter((id) => id != null),
  ).pipe(Atom.withLabel(`nitro:voice-mode-environments:${environmentId}`)),
);

/** Why voice mode ended by itself in a thread, or what it could not read there. */
export const voiceNoticeAtom = Atom.make<{
  readonly threadKey: string;
  readonly notice: VoiceTalkNotice;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("nitro:voice-mode-notice"));

export const voiceTalk = createVoiceTalkSession({
  registry: appAtomRegistry,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  threadAtom: environmentThreadDetails.quietThreadAtom,
  turnItemsAtom: environmentThreadDetails.timelineVisibleTurnItemsAtom,
  readAloud: readAloudController,
  readingSettings: () => readPreferences().readAloud,
  subscribeDictation: (listener) => {
    let recording = false;
    return globalVoiceSession.subscribe(() => {
      const now = globalVoiceSession.getSnapshot().state.phase === "recording";
      // Felt under the thumb: the microphone is open, so it is time to talk.
      if (now && !recording) impactHaptic();
      recording = now;
      listener();
    });
  },
  subscribeLevel: (listener) =>
    globalVoiceSession.subscribeMeter((decibels) => listener(voiceActivityLevel(decibels))),
  warmModels: () => {
    const prepared = appAtomRegistry.get(voicePrewarmConnectionAtom);
    if (prepared) prewarmVoiceDestination(prepared);
    warmReadAloud(readPreferences().readAloud);
  },
  inCall: () => {
    const now = Date.now();
    if (getNativeVoice().isInCall()) callSeenAt = now;
    return now - callSeenAt < AFTER_CALL_MS;
  },
  connectedAtom: ({ environmentId }) => voiceModeConnectedAtom(environmentId),
  watch: (threadRef, end) => {
    holdScreenAwake("voice-mode", true);
    const offBackgroundUse = appAtomRegistry.subscribe(
      voiceModeEnvironmentsAtom(threadRef.environmentId),
      (environmentIds) => setBackgroundUse(voiceModeUse, environmentIds),
      { immediate: true },
    );
    const offNotification = showVoiceModeNotification(threadRef, end);
    const offAppState = onAppStateChange((state) => {
      if (state === "background" && !voiceModeOutlivesApp()) end();
    });
    return (byItself) => {
      offAppState();
      offNotification(byItself);
      offBackgroundUse();
      setBackgroundUse(voiceModeUse, []);
      holdScreenAwake("voice-mode", false);
    };
  },
  notify: (notice, threadRef) =>
    appAtomRegistry.set(voiceNoticeAtom, { threadKey: scopedThreadKey(threadRef), notice }),
});

export function chooseMicMode(mode: MicMode) {
  void savePreferences({ voiceMicMode: mode });
  voiceTalk.setMic(mode === "hold" ? { mode } : { mode, muted: false });
}

export type VoiceTalkOn = Exclude<VoiceTalkView, { readonly phase: "off" }>;
