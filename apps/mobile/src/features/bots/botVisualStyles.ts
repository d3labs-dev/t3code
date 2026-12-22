import type { BotVisualStyle } from "@t3tools/client-runtime/bot-avatar";
import { msg, type Msg } from "gt-react-native";

export const BOT_VISUAL_STYLES = [
  { id: "flat", label: msg({ context: "Bot avatar finish" })`Flat` },
  { id: "glass", label: msg({ context: "Bot avatar finish" })`Glass` },
  { id: "minimal", label: msg({ context: "Bot avatar finish" })`Outline` },
] as const satisfies ReadonlyArray<{ id: BotVisualStyle; label: string | Msg }>;
