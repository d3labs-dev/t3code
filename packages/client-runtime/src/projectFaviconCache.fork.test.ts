import { describe, expect, it, vi } from "vite-plus/test";
import { botAvatarReference, EnvironmentId } from "@t3tools/contracts";

import { type BotAvatarEntry, createBotAvatarCache } from "./botAvatarCache.ts";
import type { ImageCacheStorage } from "./imageCache.ts";

const target = { environmentId: EnvironmentId.make("remote"), cwd: "/workspace" };
const image = "data:image/png;base64,aWNvbg==";
const signal = () => new AbortController().signal;

function memoryStorage<Entry>() {
  const records = new Map<string, Entry>();
  const storage: ImageCacheStorage<Entry> = {
    list: async () => [...records.values()],
    put: async (key, entry) => {
      records.set(key, entry);
    },
    remove: async (key) => {
      records.delete(key);
    },
  };
  return { records, storage };
}

describe("persistent Bot avatar cache", () => {
  it("downloads each avatar once per environment, whatever URL signs it", async () => {
    const { storage } = memoryStorage<BotAvatarEntry>();
    const load = vi.fn(async () => image);
    const avatar = {
      environmentId: target.environmentId,
      reference: botAvatarReference("a".repeat(64), "png"),
    };
    const signed = (token: string) => `https://remote.test/api/assets/${token}/avatar.png`;
    const cache = createBotAvatarCache({ storage, load });
    expect(await cache.resolve(avatar, signed("token-a"), signal())).toBe(image);
    expect(await cache.resolve(avatar, signed("token-b"), signal())).toBe(image);
    await cache.flush();
    const reloaded = createBotAvatarCache({ storage, load });
    expect(await reloaded.resolve(avatar, signed("token-c"), signal())).toBe(image);
    expect(load).toHaveBeenCalledOnce();
    expect(reloaded.peek({ ...avatar, environmentId: EnvironmentId.make("other") })).toBeNull();
    expect(
      reloaded.peek({ ...avatar, reference: botAvatarReference("b".repeat(64), "png") }),
    ).toBeNull();
  });
});
