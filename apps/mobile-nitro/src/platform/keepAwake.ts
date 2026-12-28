import { getNativeVoice } from "../state/voice.ts";

const holders = new Set<string>();

/** Keeps the screen on while anything still holds it. */
export function holdScreenAwake(holder: "recording" | "reading" | "voice-mode", on: boolean) {
  const before = holders.size > 0;
  if (on) holders.add(holder);
  else holders.delete(holder);
  const awake = holders.size > 0;
  if (awake !== before) getNativeVoice().setKeepAwake(awake);
}
