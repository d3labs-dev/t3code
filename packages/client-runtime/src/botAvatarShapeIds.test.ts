import { BOT_AVATAR_SHAPE_IDS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { BOT_AVATAR_SHAPES } from "./botAvatar.ts";

describe("BOT_AVATAR_SHAPE_IDS", () => {
  it("lists the drawn avatar shapes in order", () => {
    expect(BOT_AVATAR_SHAPES.map((shape) => shape.id)).toEqual([...BOT_AVATAR_SHAPE_IDS]);
  });
});
