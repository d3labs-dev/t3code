import { BotAvatarReference, DEFAULT_BOT_ICON_RULES } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botImageReferences, withoutDefaultIconShape } from "./BotIconRules.ts";

const reference = (digit: string) => BotAvatarReference.make(`avatar:${digit.repeat(64)}.png`);

describe("withoutDefaultIconShape", () => {
  it("unsets only the rule shapes equal to the Default Icon", () => {
    const rules = {
      ...DEFAULT_BOT_ICON_RULES,
      ruleShapes: { workDuration: "star", leftOnDelivered: "cat", lastCalled: "star" },
    } as const;
    expect(withoutDefaultIconShape(rules, "star").ruleShapes).toEqual({
      workDuration: null,
      leftOnDelivered: "cat",
      lastCalled: null,
    });
    expect(withoutDefaultIconShape(rules, "🦊")).toEqual(rules);
  });
});

describe("botImageReferences", () => {
  it("names the icon and every timeline image", () => {
    const bot = {
      icon: reference("a"),
      iconRules: {
        ...DEFAULT_BOT_ICON_RULES,
        timelines: {
          workDuration: [{ startMinutes: 0, image: reference("b") }],
          leftOnDelivered: [],
          lastCalled: [{ startMinutes: 60, image: reference("c") }],
        },
      },
    };
    expect([...botImageReferences(bot)].sort()).toEqual(
      [reference("a"), reference("b"), reference("c")].sort(),
    );
  });
});
