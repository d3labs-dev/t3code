import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotId, type BotHarnessProfile, BotSlug } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeFakeMuse, makeHarness, startConversation } from "./adapter.testkit.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

describe("MuseAdapterV2", () => {
  it.effect("sends a Bot's profile on a session's first turn and after Muse compacts it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      const sentProfile: Array<boolean> = [];
      for (const ordinal of [1, 2, 3]) {
        const { nativeId } = yield* startConversation(harness, fake, ordinal);
        const call = fake.calls.findLast((entry) => entry.method === "turn/start");
        const input = call?.params.input as ReadonlyArray<{ readonly text?: string }> | undefined;
        sentProfile.push(
          (input ?? []).some((part) => part.text === "You are Scout.\n\nRoster: scout, builder."),
        );
        if (ordinal === 2) {
          yield* fake.emit("item/completed", {
            item: {
              itemId: "auto-compact",
              kind: "compaction",
              revision: 1,
              status: "completed",
              turnId: nativeId,
              outcome: "compacted",
            },
          });
        }
        yield* fake.emit("turn/completed", { turnId: nativeId, terminal: "completed" });
        yield* harness.takeEvent("turn.terminal");
      }
      assert.deepStrictEqual(sentProfile, [true, false, true]);
    }).pipe(
      Effect.scoped,
      Effect.provideService(BotHarnessResolver.BotHarnessResolver, {
        resolve: () =>
          Effect.succeedSome<BotHarnessProfile>({
            botId: BotId.make("bot-scout"),
            slug: BotSlug.make("scout"),
            name: "Scout",
            systemPromptMode: "custom",
            staticInstructions: "You are Scout.",
            dynamicContext: "Roster: scout, builder.",
            tools: [],
            mcpServers: {},
            additionalDirectories: [],
          }),
        pendingUpdate: () => Effect.succeedNone,
      }),
      Effect.provide(testLayer),
    ),
  );
});
