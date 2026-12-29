import type { VoiceTalkNotice } from "@t3tools/client-runtime/voice-bar";
import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import type { VoiceTalkOn } from "./voiceTalk.ts";

/** What voice mode is doing, for the voice bar and the notification. */
export function voiceStatusText(
  m: MessageResolver,
  view: VoiceTalkOn,
  dictation: VoiceInputPhase,
  reading: "loading" | "playing" | null,
): string {
  if (view.hold === "call") return m(msg("Paused for a call"));
  if (reading === "loading") return m(msg("Preparing to speak"));
  if (reading === "playing") return m(msg({ context: "voice bar status" })`Speaking`);
  if (view.hold === "offline") return m(msg({ context: "connection status" })`Reconnecting`);
  if (dictation === "recording") return m(msg({ context: "voice bar status" })`Listening`);
  if (dictation === "transcribing" || dictation === "post-processing" || view.phase === "sending")
    return m(msg({ context: "voice bar status" })`Sending`);
  if (view.held || dictation === "preparing") return m(msg("Opening the microphone"));
  switch (view.phase) {
    case "working":
      return m(msg({ context: "voice bar status, the agent is working" })`Working`);
    case "speaking":
      return m(msg("Preparing to speak"));
    case "paused":
      switch (view.reason) {
        case "approval":
          return m(msg("Waiting for your permission on the screen"));
        case "input":
          return m(msg("Waiting for your answer"));
        case "failed":
          return m(msg("The turn failed"));
        case "interrupted":
          return m(msg("The turn stopped"));
      }
    case "listening":
      return view.mic.mode === "open" && view.mic.muted
        ? m(msg({ context: "voice bar status, the microphone is off" })`Muted`)
        : m(msg({ context: "voice bar status, waiting for the person to talk" })`Ready`);
  }
}

export function voiceNoticeText(m: MessageResolver, notice: VoiceTalkNotice) {
  switch (notice.kind) {
    case "silence":
      return {
        text: m(msg("Voice mode turned off")),
        detail: m(msg("Nothing was heard for 2 minutes.")),
      };
    case "not-sent":
      return {
        text: m(msg("Voice mode turned off")),
        detail: m(msg("Your message was not sent. It may still be in the composer.")),
      };
    case "connection-lost":
      return {
        text: m(msg("Voice mode turned off")),
        detail: m(msg("The connection was lost and didn't come back.")),
      };
    case "read-error":
      return {
        text: m(msg("Could not read aloud")),
        ...(notice.message ? { detail: notice.message } : {}),
      };
    case "no-voice":
      return {
        text: m(msg("Replies cannot be read aloud")),
        detail: m(
          msg("Choose a voice in Settings → Voice. Voice mode keeps listening and sending."),
        ),
      };
  }
}
