import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  type BotHarnessProfile,
  BotSlug,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeCursorAdapterV2 } from "./adapter.ts";
import { makeFinishingCursorAgent } from "./adapter.testkit.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

const BOT_PROFILE: BotHarnessProfile = {
  botId: BotId.make("bot-scout"),
  slug: BotSlug.make("scout"),
  name: "Scout",
  systemPromptMode: "custom",
  staticInstructions: "You are Scout.",
  dynamicContext: "Roster: scout, builder.",
  tools: [],
  mcpServers: {},
  additionalDirectories: [],
};

describe("CursorAdapterV2", () => {
  it.effect("gives a Bot's thread its Bot profile only with its first message", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-v2-bot-" });
      const agent = yield* makeFinishingCursorAgent;
      const instanceId = ProviderInstanceId.make("cursor");
      const threadId = ThreadId.make("cursor-bot-thread");
      const modelSelection = { instanceId, model: "composer-2.5" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const adapter = yield* makeCursorAdapterV2({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, agent.runner),
        Effect.provideService(BotHarnessResolver.BotHarnessResolver, {
          resolve: () => Effect.succeedSome(BOT_PROFILE),
          pendingUpdate: () => Effect.succeedNone,
        }),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("cursor-bot-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      for (const runOrdinal of [1, 2]) {
        yield* runtime.startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make(`cursor-bot-run-${runOrdinal}`),
          runOrdinal,
          providerTurnOrdinal: runOrdinal,
          attemptId: RunAttemptId.make(`cursor-bot-attempt-${runOrdinal}`),
          rootNodeId: NodeId.make(`cursor-bot-root-${runOrdinal}`),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-bot-project"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor Bot",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          message: {
            messageId: MessageId.make(`cursor-bot-message-${runOrdinal}`),
            createdBy: "user",
            creationSource: "web",
            text: "Plan the week.",
            attachments: [],
          },
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
      }
      assert.include(yield* agent.nextMessage, "You are Scout.\n\nRoster: scout, builder.");
      assert.notInclude(yield* agent.nextMessage, "You are Scout.");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
      ),
    ),
  );
});
