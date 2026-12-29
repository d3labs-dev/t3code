import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { currentAppState } from "../../platform/deviceSignals.ts";
import { showVoiceModeService, stopVoiceModeService } from "../../platform/voiceModeService.ts";
import { botsEnvironment } from "../../state/bots.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { readAloudController } from "../readAloud/playback.ts";
import { globalVoiceSession } from "../voice/voiceSession.ts";
import { voiceNoticeText, voiceStatusText } from "./voiceModeTexts.ts";
import { voiceNoticeAtom, voiceTalk } from "./voiceTalk.ts";

function title(threadRef: ScopedThreadRef): string {
  return (
    appAtomRegistry.get(botsEnvironment.botForThreadAtom(threadRef))?.bot.name ??
    appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(threadRef))?.title ??
    m(msg("Agent"))
  );
}

function status(): string {
  const view = voiceTalk.getView();
  if (view.phase === "off") return "";
  const reading = readAloudController.getSnapshot().status;
  return voiceStatusText(
    m,
    view,
    globalVoiceSession.getSnapshot().state.phase,
    reading === "loading" || reading === "playing" ? reading : null,
  );
}

/** Why voice mode ended while nobody could see it, or undefined when that needs no words. */
function farewell(threadRef: ScopedThreadRef) {
  const shown = appAtomRegistry.get(voiceNoticeAtom);
  const notice = shown?.threadKey === scopedThreadKey(threadRef) ? shown.notice : null;
  if (notice?.kind === "silence") return undefined;
  const { text, detail } = voiceNoticeText(
    m,
    notice?.kind === "connection-lost" ? notice : { kind: "not-sent" },
  );
  return { title: text, text: detail ?? "" };
}

/**
 * Keeps voice mode going outside the app, with a notification that says what it does and can end
 * it. The returned stop learns whether voice mode ended by itself.
 */
export function showVoiceModeNotification(threadRef: ScopedThreadRef, end: () => void) {
  const name = title(threadRef);
  let shown: string | null = null;
  const show = () => {
    const text = status();
    if (text === shown) return;
    shown = text;
    showVoiceModeService(
      { title: name, text, endLabel: m(msg({ context: "verb, ends voice mode" })`End`) },
      end,
    );
  };
  show();
  const subscriptions = [voiceTalk, globalVoiceSession, readAloudController].map((source) =>
    source.subscribe(show),
  );
  return (byItself: boolean) => {
    for (const unsubscribe of subscriptions) unsubscribe();
    stopVoiceModeService(
      byItself && currentAppState() === "background" ? farewell(threadRef) : undefined,
    );
  };
}
