import {
  SPOKEN_APPROVAL,
  spokenQuestion,
  type VoiceTalkView,
} from "@t3tools/client-runtime/voice-bar";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import { useMessages } from "gt-react";
import { useEffect } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { readAloudController } from "../speech/readAloud";
import { dispatch, readingSettings } from "./voiceModeStore";

export const pressToTalk = () => dispatch({ type: "press", at: Date.now() });
export const releaseToSend = () => dispatch({ type: "release", at: Date.now() });

/** The request on screen that voice mode waits for. */
export type WaitingRequest =
  | { readonly kind: "approval"; readonly id: string }
  | {
      readonly kind: "question";
      readonly id: string;
      readonly question: OrchestrationV2UserInputQuestion;
    };

/** Reads the waiting request aloud while voice mode is paused for it. */
export function useSpokenRequest(view: VoiceTalkView | null, request: WaitingRequest | null) {
  const m = useMessages();
  const waiting =
    view?.phase === "paused" && (view.reason === "approval" || view.reason === "input");
  const readId = waiting && request ? `voice-request:${request.id}` : null;
  const speak = useStableCallback(async (id: string, live: () => boolean) => {
    if (!request) return;
    const text =
      request.kind === "approval" ? m(SPOKEN_APPROVAL) : spokenQuestion(request.question, m);
    const settings = await readingSettings();
    if (settings && live()) await readAloudController.start(id, text, settings);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the agent opens and closes the request, and its reading starts and stops with it
  useEffect(() => {
    if (readId === null) return;
    let live = true;
    void speak(readId, () => live);
    return () => {
      live = false;
      if (readAloudController.getSnapshot().id === readId) readAloudController.stop();
    };
  }, [readId, speak]);
}

type ShortcutSpeech = {
  readonly available: boolean;
  readonly state: VoiceInputState;
  start(): Promise<void>;
  stop(): Promise<void>;
  bindRecording(): { stop(): Promise<void>; cancel(): void };
  cancel(): void;
};

/** The dictation shortcut while voice mode is on: it is hold to talk, and letting go sends. */
export function voiceShortcutSpeech<Speech extends ShortcutSpeech>(
  speech: Speech,
  view: VoiceTalkView | null,
): ShortcutSpeech {
  if (view === null) return speech;
  const release = async () => releaseToSend();
  return {
    available: speech.available,
    state: speech.state,
    start: async () => pressToTalk(),
    stop: release,
    bindRecording: () => ({ stop: release, cancel: () => speech.cancel() }),
    cancel: () => speech.cancel(),
  };
}
