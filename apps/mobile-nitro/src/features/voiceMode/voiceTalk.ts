import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createVoiceTalkSession,
  type MicMode,
  voiceActivityLevel,
  type VoiceTalkView,
} from "@t3tools/client-runtime/voice-bar";
import type { VoiceModeNotice } from "@t3tools/client-runtime/voice-mode";
import * as Atom from "effect/reactivity/Atom";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { holdScreenAwake } from "../../platform/keepAwake.ts";
import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads.ts";
import {
  getNativeVoice,
  prewarmVoiceDestination,
  voicePrewarmConnectionAtom,
} from "../../state/voice.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { readAloudController, warmReadAloud } from "../readAloud/playback.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";

const CALL_CHECK_MS = 500;

/** Why voice mode ended by itself in a thread, or what it could not read there. */
export const voiceNoticeAtom = Atom.make<{
  readonly threadKey: string;
  readonly notice: VoiceModeNotice;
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
  watch: (end) => {
    holdScreenAwake("voice-mode", true);
    const offAppState = onAppStateChange((state) => {
      if (state === "background") end();
    });
    const calls = setInterval(() => {
      if (getNativeVoice().isInCall()) end();
    }, CALL_CHECK_MS);
    return () => {
      clearInterval(calls);
      offAppState();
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
