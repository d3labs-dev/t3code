import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as BotHarnessResolver from "../orchestration-v2/Adapters/BotHarnessResolver.ts";
import * as BotFolders from "./BotFolders.ts";
import { layerBotHarnessResolver } from "./BotHarnessProfile.ts";
import * as BotStore from "./BotStore.ts";

const unreadable = new BotStore.BotStoreError({ operation: "findByThreadId", cause: "disk" });

it.layer(
  layerBotHarnessResolver.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(BotStore.BotStore)({
          findByThreadId: () => Effect.fail(unreadable),
          findByHeartbeatThreadId: () => Effect.fail(unreadable),
        }),
        Layer.mock(BotFolders.BotFolders)({
          root: "/home/user/.t3/bots",
          sharedDir: "/home/user/.t3/bots/_shared",
          folderFor: (botId) => `/home/user/.t3/bots/${botId}`,
        }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
)("an unreadable Bot store", (it) => {
  it.effect("stops a turn in a Bot's folder, and leaves other threads alone", () =>
    Effect.gen(function* () {
      const resolver = yield* BotHarnessResolver.BotHarnessResolver;
      const threadId = ThreadId.make("thread-spook");

      const inBotFolder = yield* Effect.flip(
        resolver.resolve({ threadId, cwd: "/home/user/.t3/bots/spook" }),
      );
      expect(inBotFolder).toBeInstanceOf(BotHarnessResolver.BotHarnessUnavailableError);

      const elsewhere = yield* resolver.resolve({ threadId, cwd: "/home/user/code/app" });
      expect(Option.isNone(elsewhere)).toBe(true);
    }),
  );
});
