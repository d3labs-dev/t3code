import {
  type BotAvatarEntry,
  createBotAvatarCache,
} from "@t3tools/client-runtime/bot-avatar-cache";
import { createProjectFaviconImageLoader } from "@t3tools/client-runtime/project-favicon-cache";
import type { ImageCacheStorage } from "@t3tools/client-runtime/image-cache";
import { BotAvatarReference } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { saveAndroidBotAvatar } from "../features/agent-awareness/androidNotifications";
import { createImageCacheDatabaseStorage } from "./imageCacheDatabase";
import { downscaleProjectFavicon } from "./projectFaviconDatabaseCache";

const decodeStoredAvatar = Schema.decodeUnknownOption(
  Schema.Struct({ reference: BotAvatarReference, dataUrl: Schema.String }),
);

function mirrorToNotifications(
  storage: ImageCacheStorage<BotAvatarEntry>,
): ImageCacheStorage<BotAvatarEntry> {
  return {
    ...storage,
    list: async () => {
      const entries = await storage.list();
      for (const stored of entries
        .map((entry) => decodeStoredAvatar(entry))
        .filter(Option.isSome)) {
        saveAndroidBotAvatar(stored.value.reference, stored.value.dataUrl);
      }
      return entries;
    },
    put: async (key, entry) => {
      await storage.put(key, entry);
      saveAndroidBotAvatar(entry.reference, entry.dataUrl);
    },
  };
}

export const botAvatarDatabaseCache = createBotAvatarCache({
  storage: mirrorToNotifications(createImageCacheDatabaseStorage("bot-avatar")),
  load: createProjectFaviconImageLoader({ downscale: downscaleProjectFavicon }),
});
