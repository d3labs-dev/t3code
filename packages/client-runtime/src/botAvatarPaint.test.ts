import { describe, expect, it } from "vite-plus/test";

import { BOT_THEME_COLOR } from "./botAvatar.ts";
import { botAvatarPaint } from "./botAvatarPaint.ts";

const THEME = {
  "--color-primary": "#4c8de0",
  "--color-primary-foreground": "#fafafa",
  "--color-foreground": "#111111",
  "--color-card": "#ffffff",
} as const;

describe("botAvatarPaint", () => {
  it("paints the theme color with the theme's own primary and foreground", () => {
    const paint = botAvatarPaint(BOT_THEME_COLOR, "flat", THEME);
    expect(paint.fill).toBe(THEME["--color-primary"]);
    expect(paint.eyes).toBe(THEME["--color-primary-foreground"]);
  });

  it("gives flat bodies contrasting eyes and a hairline at the extremes", () => {
    const ink = botAvatarPaint("#242429", "flat", THEME);
    expect(ink.eyes).toBe("#fafafa");
    expect(ink.stroke).toBe("rgba(255, 255, 255, 0.16)");

    const cream = botAvatarPaint("#ece8df", "flat", THEME);
    expect(cream.eyes).toBe("#18181b");
    expect(cream.stroke).toBe("rgba(0, 0, 0, 0.12)");
  });
});
