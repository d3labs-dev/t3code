import { BOT_DEFAULT_ICON } from "@t3tools/contracts/bot";
import { describe, expect, it } from "vite-plus/test";

import {
  BOT_AVATAR_SHAPES,
  DEFAULT_BOT_AVATAR_SHAPE,
  botAvatarExpression,
  botAvatarState,
  botIconAt,
  findBotAvatarShape,
  isBotImageIcon,
  isCustomBotEmoji,
  resolveBotAvatarGlyph,
} from "./botAvatar.ts";

const PNG_ICON =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const STORED_ICON = `avatar:${"0123456789abcdef".repeat(4)}.webp`;

describe("findBotAvatarShape", () => {
  it("finds shapes by id regardless of case and padding", () => {
    expect(findBotAvatarShape("cat")?.id).toBe("cat");
    expect(findBotAvatarShape(" Cloud ")?.id).toBe("cloud");
  });

  it("returns null for unknown icons", () => {
    expect(findBotAvatarShape("rocket")).toBeNull();
    expect(findBotAvatarShape("🦊")).toBeNull();
  });

  it("includes the contract's default icon", () => {
    expect(findBotAvatarShape(BOT_DEFAULT_ICON)).not.toBeNull();
    expect(new Set(BOT_AVATAR_SHAPES.map((shape) => shape.id)).size).toBe(14);
  });
});

describe("isCustomBotEmoji", () => {
  it("accepts one or two graphemes, including joined emoji and flags", () => {
    for (const icon of ["🦊", "👩‍💻", "🇯🇵", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "👍🏽👍🏽", "猫", "AI"]) {
      expect(isCustomBotEmoji(icon)).toBe(true);
    }
  });

  it("rejects shape ids, empty text, and longer strings", () => {
    for (const icon of ["cat", "  ", "rocket", "🦊🦊🦊", "🇯🇵🇺🇸🇫🇷"]) {
      expect(isCustomBotEmoji(icon)).toBe(false);
    }
  });

  it("counts graphemes the way Intl.Segmenter does", () => {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const icon of [
      "🛰️",
      "🛰️🛰️",
      "❤️‍🔥❤️",
      "🧑🏿‍🚀",
      "👁️‍🗨️",
      "🏳️‍🌈A",
      "🇯🇵🇺",
      "éé",
      "x̃yz",
      "#️⃣1️⃣",
      "😀😀😀",
      "🏴󠁧󠁢󠁥󠁮󠁧󠁿🏴󠁧󠁢󠁥󠁮󠁧󠁿🏴󠁧󠁢󠁥󠁮󠁧󠁿",
    ]) {
      expect(isCustomBotEmoji(icon), icon).toBe([...segmenter.segment(icon)].length <= 2);
    }
  });
});

describe("resolveBotAvatarGlyph", () => {
  it("draws shape ids as shapes", () => {
    expect(resolveBotAvatarGlyph("cat")).toEqual({
      kind: "shape",
      shape: findBotAvatarShape("cat"),
    });
  });

  it("renders custom emoji as text", () => {
    expect(resolveBotAvatarGlyph(" 🦊 ")).toEqual({ kind: "emoji", emoji: "🦊" });
  });

  it("renders uploaded raster data URLs as images", () => {
    expect(resolveBotAvatarGlyph(` ${PNG_ICON} `)).toEqual({ kind: "image", src: PNG_ICON });
    expect(resolveBotAvatarGlyph("data:image/webp;base64,UklGRg==").kind).toBe("image");
  });

  it("loads avatar references from the Bot's stored image", () => {
    expect(resolveBotAvatarGlyph(STORED_ICON)).toEqual({
      kind: "stored-image",
      reference: STORED_ICON,
    });
  });

  it("tells pickers both stored and unsaved images are images", () => {
    for (const icon of [STORED_ICON, PNG_ICON]) expect(isBotImageIcon(icon)).toBe(true);
    for (const icon of ["cat", "🦊"]) expect(isBotImageIcon(icon)).toBe(false);
  });

  it("never renders SVG, script or other URLs as images", () => {
    for (const icon of [
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "javascript:alert(1)",
      "https://example.com/avatar.png",
      'data:image/png;base64,abc"onerror=alert(1)',
      `avatar:${"0123456789abcdef".repeat(4)}.svg`,
      "avatar:../../secrets.png",
    ]) {
      expect(resolveBotAvatarGlyph(icon)).toEqual({
        kind: "shape",
        shape: DEFAULT_BOT_AVATAR_SHAPE,
      });
    }
  });

  it("falls back to the default shape for icons it can't draw", () => {
    expect(resolveBotAvatarGlyph("rocket-launch")).toEqual({
      kind: "shape",
      shape: DEFAULT_BOT_AVATAR_SHAPE,
    });
    expect(DEFAULT_BOT_AVATAR_SHAPE.id).toBe(BOT_DEFAULT_ICON);
  });
});

describe("botAvatarExpression", () => {
  it("maps Bot status and mute state to eye expressions", () => {
    expect(botAvatarExpression("idle", false)).toBe("calm");
    expect(botAvatarExpression(null, false)).toBe("calm");
    expect(botAvatarExpression("working", false)).toBe("focused");
    expect(botAvatarExpression("waiting", false)).toBe("attentive");
    expect(botAvatarExpression("error", false)).toBe("error");
    expect(botAvatarExpression("working", true)).toBe("asleep");
  });
});

describe("botIconAt", () => {
  const MINUTE = 60_000;
  const since = 1_800_000_000_000;
  const rules = {
    working: [
      { after: 0, icon: "🧐" },
      { after: 30, icon: "🥵" },
    ],
    needsYou: [{ after: 0, icon: "👋" }],
    idle: [{ after: 1440, icon: "😴" }],
  };
  const at = (entry: Parameters<typeof botAvatarState>[0], elapsedMs: number) =>
    botIconAt({
      baseIcon: "cat",
      rules,
      state: botAvatarState(entry),
      sinceMs: since,
      serverNowMs: since + elapsedMs,
    });
  const live = { muted: false, archivedAt: null };

  it.each([
    ["the first step at once", "working", undefined, live, 0, "🧐", since + 30 * MINUTE],
    ["the step it reached", "working", undefined, live, 45 * MINUTE, "🥵", null],
    [
      "the base icon before any step",
      "idle",
      undefined,
      live,
      60 * MINUTE,
      "cat",
      since + 1440 * MINUTE,
    ],
    ["the needs-you step for an idle Bot with an unread reply", "idle", true, live, 0, "👋", null],
    [
      "the needs-you step for a Bot waiting on an answer",
      "waiting",
      undefined,
      live,
      0,
      "👋",
      null,
    ],
    ["the base icon for a state without steps", "error", undefined, live, 90 * MINUTE, "cat", null],
    [
      "a server clock behind `since` as no time spent",
      "working",
      undefined,
      live,
      -5 * MINUTE,
      "🧐",
      since + 30 * MINUTE,
    ],
    [
      "the base icon while muted",
      "working",
      undefined,
      { ...live, muted: true },
      45 * MINUTE,
      "cat",
      null,
    ],
    [
      "the base icon once archived",
      "working",
      undefined,
      { ...live, archivedAt: "2026-12-01T00:00:00.000Z" },
      45 * MINUTE,
      "cat",
      null,
    ],
  ] as const)("shows %s", (_name, status, unread, bot, elapsedMs, icon, nextChangeAtMs) => {
    expect(at({ status, ...(unread ? { unread } : {}), bot }, elapsedMs)).toEqual({
      icon,
      nextChangeAtMs,
    });
  });

  it("shows the base icon for a Bot without rules", () => {
    const entry = { status: "working" as const, bot: live };
    expect(
      botIconAt({
        baseIcon: "cat",
        rules: undefined,
        state: botAvatarState(entry),
        sinceMs: since,
        serverNowMs: since + 45 * MINUTE,
      }),
    ).toEqual({ icon: "cat", nextChangeAtMs: null });
  });
});
