import type { BotVisualStyle } from "@t3tools/client-runtime/bot-avatar";
import { botAccentColor, flatBotBody } from "@t3tools/client-runtime/bot-avatar-paint";
import { msg } from "gt-react";
import type { CSSProperties } from "react";

export const BOT_VISUAL_STYLES = [
  { id: "flat", label: msg("Flat") },
  { id: "glass", label: msg("Wallpaper glass") },
  { id: "minimal", label: msg("Outline") },
] as const satisfies ReadonlyArray<{ id: BotVisualStyle; label: string }>;

const FUNCTIONAL_COLOR = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([\d\s.,%/+-]+\)$/i;
const THEME_ACCENT = "var(--primary)";

/** The CSS color a Bot paints with; unreadable stored colors fall back to the default. */
export function resolveBotAccentColor(color: string): string {
  const trimmed = color.trim().toLowerCase();
  return FUNCTIONAL_COLOR.test(trimmed) ? trimmed : botAccentColor(color, THEME_ACCENT);
}

export interface BotAvatarPaint {
  /** Fill and edge for the sculpted body; edges are screen pixels, so pair with a non-scaling stroke. */
  readonly body: CSSProperties;
  readonly eyes: string;
  /** Backdrop for emoji avatars. */
  readonly disc: CSSProperties;
}

/** The accent is runtime data, so the paint can't be a class. */
export function botAvatarPaint(color: string, visualStyle: BotVisualStyle): BotAvatarPaint {
  const accent = resolveBotAccentColor(color);
  switch (visualStyle) {
    case "flat": {
      const { eyes, edge } = flatBotBody(accent);
      return {
        body: edge === null ? { fill: accent } : { fill: accent, stroke: edge, strokeWidth: 1 },
        eyes: accent === THEME_ACCENT ? "var(--primary-foreground)" : eyes,
        disc: { backgroundColor: `color-mix(in srgb, ${accent} 18%, transparent)` },
      };
    }
    case "glass": {
      const edge = `color-mix(in srgb, ${accent} 65%, var(--foreground))`;
      return {
        body: {
          fill: `color-mix(in srgb, color-mix(in srgb, ${accent} 52%, var(--glass-surface)) 82%, transparent)`,
          stroke: edge,
          strokeWidth: 1,
        },
        eyes: "var(--foreground)",
        disc: {
          backgroundColor: `color-mix(in srgb, color-mix(in srgb, ${accent} 30%, var(--glass-surface)) 72%, transparent)`,
          boxShadow: `inset 0 0 0 1px ${edge}`,
        },
      };
    }
    case "minimal": {
      const line = `color-mix(in srgb, ${accent} 65%, var(--foreground))`;
      return {
        body: {
          fill: `color-mix(in srgb, ${accent} 10%, transparent)`,
          stroke: line,
          strokeWidth: 1.5,
        },
        eyes: line,
        disc: {
          backgroundColor: `color-mix(in srgb, ${accent} 10%, transparent)`,
          boxShadow: `inset 0 0 0 1.5px ${line}`,
        },
      };
    }
  }
}
