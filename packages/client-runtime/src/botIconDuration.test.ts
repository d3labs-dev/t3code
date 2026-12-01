import { describe, expect, it } from "vite-plus/test";

import { formatBotIconMinutes, parseBotIconMinutes } from "./botIconDuration.ts";

describe("parseBotIconMinutes", () => {
  it("reads minutes, hours and days in any case, with an optional space", () => {
    expect(parseBotIconMinutes("15m")).toBe(15);
    expect(parseBotIconMinutes("16h")).toBe(960);
    expect(parseBotIconMinutes("2d")).toBe(2_880);
    expect(parseBotIconMinutes("15 M")).toBe(15);
    expect(parseBotIconMinutes(" 3H ")).toBe(180);
  });

  it("reads a bare number as minutes", () => {
    expect(parseBotIconMinutes("15")).toBe(15);
    expect(parseBotIconMinutes("0")).toBe(0);
  });

  it("accepts up to 365d", () => {
    expect(parseBotIconMinutes("365d")).toBe(525_600);
    expect(parseBotIconMinutes("525600")).toBe(525_600);
  });

  it("rejects anything over 365d", () => {
    expect(parseBotIconMinutes("366d")).toBeNull();
    expect(parseBotIconMinutes("525601m")).toBeNull();
    expect(parseBotIconMinutes("99999999999999999999d")).toBeNull();
  });

  it.each([
    "30s",
    "1.5h",
    "1,5h",
    "1h30m",
    "1h 30m",
    "-5m",
    "",
    "  ",
    "m",
    "15min",
    "+15m",
    "15mm",
    "1e3",
  ])("rejects %j", (text) => {
    expect(parseBotIconMinutes(text)).toBeNull();
  });
});

describe("formatBotIconMinutes", () => {
  it("uses the largest unit that divides evenly", () => {
    expect(formatBotIconMinutes(0)).toBe("0m");
    expect(formatBotIconMinutes(90)).toBe("90m");
    expect(formatBotIconMinutes(120)).toBe("2h");
    expect(formatBotIconMinutes(1_500)).toBe("25h");
    expect(formatBotIconMinutes(2_880)).toBe("2d");
    expect(formatBotIconMinutes(525_600)).toBe("365d");
  });

  it("round-trips through the parser", () => {
    for (const minutes of [0, 1, 59, 60, 90, 1_440, 1_441, 525_600]) {
      expect(parseBotIconMinutes(formatBotIconMinutes(minutes))).toBe(minutes);
    }
  });
});
