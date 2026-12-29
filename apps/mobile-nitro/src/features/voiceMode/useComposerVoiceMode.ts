import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  SPOKEN_APPROVAL,
  spokenQuestion,
  type VoiceTalkHost,
  type VoiceTalkNotice,
} from "@t3tools/client-runtime/voice-bar";
import type { VoiceModeDictation } from "@t3tools/client-runtime/voice-mode";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readAloudController } from "../readAloud/playback.ts";
import type { Dictation } from "../thread/dictation.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { voiceModeIsReady } from "./voiceModeSetup.ts";
import { voiceNoticeAtom, voiceTalk, type VoiceTalkOn } from "./voiceTalk.ts";

/** The voice bar of this thread, or null while voice mode is off or runs in another one. */
export function useVoiceTalk(threadRef: ScopedThreadRef): VoiceTalkOn | null {
  const view = useSyncExternalStore(voiceTalk.subscribe, voiceTalk.getView);
  return view.phase !== "off" && view.threadKey === scopedThreadKey(threadRef) ? view : null;
}

/** Whether words for this message box are being said, written down, or about to be sent. */
export function useIsDictatedInto(ownerKey: string): boolean {
  return useSyncExternalStore(globalVoiceSession.subscribe, () => {
    const { pendingSend, ownerKey: owner, state } = globalVoiceSession.getSnapshot();
    return (
      pendingSend?.ownerKey === ownerKey ||
      (owner === ownerKey && voiceInputBlocksSubmission(state))
    );
  });
}

export function useVoiceNotice(threadRef: ScopedThreadRef): VoiceTalkNotice | null {
  const shown = useAtomValue(voiceNoticeAtom);
  return shown?.threadKey === scopedThreadKey(threadRef) ? shown.notice : null;
}

export const dismissVoiceNotice = () => appAtomRegistry.set(voiceNoticeAtom, null);

function dictationOf(ownerKey: string): VoiceModeDictation {
  const { ownerKey: owner, state, pendingSend } = globalVoiceSession.getSnapshot();
  const owned = owner === ownerKey;
  return {
    phase: owned ? state.phase : "idle",
    errorCode: owned ? (state.errorCode ?? null) : null,
    sendQueued: pendingSend?.ownerKey === ownerKey,
  };
}

/** The next start would write a failed recording down again instead of listening. */
function dropFailedRecording() {
  if (globalVoiceSession.getSnapshot().state.phase === "error") globalVoiceSession.cancel();
}

/**
 * Opens voice mode in this message box. It ends when the box goes away, another screen covers it,
 * or `available` turns false.
 */
export function useOpenVoiceMode(input: {
  readonly threadRef: ScopedThreadRef;
  readonly ownerKey: string;
  readonly dictation: Dictation;
  readonly available: boolean;
}) {
  const { threadRef, available } = input;
  const [opening, setOpening] = useState(false);
  const focused = useIsFocused();
  const threadKey = scopedThreadKey(threadRef);
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  const host = useRef<VoiceTalkHost | null>(null);
  const offered = useRef<string | null>(null);
  useEffect(() => {
    if (!focused || !available) return;
    offered.current = threadKey;
    return () => {
      offered.current = null;
      if (host.current) voiceTalk.close(host.current);
    };
  }, [focused, available, threadKey]);

  const open = async () => {
    if (opening) return;
    setOpening(true);
    const ready = await voiceModeIsReady(input.dictation.isAvailable).finally(() =>
      setOpening(false),
    );
    if (!ready || offered.current !== threadKey) return;
    dropFailedRecording();
    // A question that arrives mid-sentence changes the box's draft, not the one being dictated into.
    let owner = latest.current.ownerKey;
    host.current = {
      threadRef,
      dictation: () => dictationOf(owner),
      startDictation: () => {
        dropFailedRecording();
        owner = latest.current.ownerKey;
        return latest.current.dictation.start();
      },
      submit: () => void globalVoiceSession.queueSend(owner, { voiceMode: true }),
      cancelDictation: () => globalVoiceSession.cancel(owner),
    };
    dismissVoiceNotice();
    voiceTalk.open(host.current, readPreferences().voiceMicMode);
  };
  return { open, opening };
}

/** The request on screen that voice mode waits for. */
export type WaitingRequest =
  | { readonly kind: "approval"; readonly id: string }
  | {
      readonly kind: "question";
      readonly id: string;
      readonly question: OrchestrationV2UserInputQuestion;
    };

/** Reads the waiting request aloud while voice mode is paused for it. */
export function useSpokenRequest(
  view: VoiceTalkOn | null,
  threadRef: ScopedThreadRef,
  request: WaitingRequest | null,
) {
  const m = useMessages();
  const waiting =
    view?.phase === "paused" &&
    view.hold === null &&
    (view.reason === "approval" || view.reason === "input");
  const readId = waiting && request ? `voice-request:${request.id}` : null;
  const speak = useEffectEvent(async (id: string) => {
    if (!request) return;
    const text =
      request.kind === "approval" ? m(SPOKEN_APPROVAL) : spokenQuestion(request.question, m);
    await readAloudController.start(id, text, readPreferences().readAloud);
    const { id: failed, status, error } = readAloudController.getSnapshot();
    if (failed === id && status === "error")
      appAtomRegistry.set(voiceNoticeAtom, {
        threadKey: scopedThreadKey(threadRef),
        notice: { kind: "read-error", message: error ?? null },
      });
  });
  useEffect(() => {
    if (readId === null) return;
    void speak(readId);
    return () => {
      if (readAloudController.getSnapshot().id === readId) readAloudController.stop();
    };
  }, [readId]);
}
