import { BotAvatarReference, BotId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { assetImageCacheKey, assetImageSource } from "./assetImageSource";

const environmentId = EnvironmentId.make("environment-1");

describe("assetImageSource", () => {
  it("caches a Bot avatar under its content reference across re-signed URLs", () => {
    const avatar = BotAvatarReference.make(`avatar:${"ab".repeat(32)}.webp`);
    const resource = { _tag: "bot-avatar", botId: BotId.make("bot-1"), avatar } as const;
    const first = assetImageSource(environmentId, resource, "https://host/api/assets/a/x.webp");
    const second = assetImageSource(environmentId, resource, "https://host/api/assets/b/x.webp");

    expect(first.cacheKey).toBeDefined();
    expect(second.cacheKey).toBe(first.cacheKey);
    expect(
      assetImageCacheKey(environmentId, {
        ...resource,
        avatar: BotAvatarReference.make(`avatar:${"cd".repeat(32)}.webp`),
      }),
    ).not.toBe(first.cacheKey);
  });
});
