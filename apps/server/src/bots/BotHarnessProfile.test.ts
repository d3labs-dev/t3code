import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug } from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as ServerConfig from "../config.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import {
  claudeMcpQueryOverrides,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotFolders from "./BotFolders.ts";
import { layerBotHarnessResolver, resolveBotHarnessProfile } from "./BotHarnessProfile.ts";
import * as BotStore from "./BotStore.ts";

const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const unreadable = new BotStore.BotStoreError({ operation: "findByThreadId", cause: "disk" });

it.layer(
  layerBotHarnessResolver.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(BotStore.BotStore)({
          findByThreadId: () => Effect.fail(unreadable),
        }),
        Layer.mock(BotFolders.BotFolders)({
          root: "/home/user/.t3/bots",
          folderFor: (botId) => `/home/user/.t3/bots/${botId}`,
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        NodeServices.layer,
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

it.effect(
  "gives a Bot's Claude session the Settings → Tools servers, and none its record still lists",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-tools-" });
      const whatsapp = {
        type: "http",
        url: TrimmedNonEmptyString.make("https://executor.example/mcp"),
        headers: [],
      } as const;
      const settingsLayer = ServerSettings.layerTest({
        mcpServers: { whatsapp: { enabled: true, transport: whatsapp } },
      });
      const config = ServerConfig.layerTest(baseDir, baseDir);
      // As an older server stored it, with MCP servers of the Bot's own.
      const recorded = {
        id: BotId.make("bot-spook"),
        slug: BotSlug.make("spook"),
        name: "Spook",
        role: "",
        groupName: null,
        icon: "squircle",
        color: "#6366f1",
        isPrimary: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-haiku-4-5",
        },
        runtimeMode: "full-access",
        systemPromptMode: "custom",
        muted: false,
        threadId: ThreadId.make("thread-spook"),
        folderPath: `${baseDir}/bots/spook`,
        archivedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        mcpServerNames: [],
        customMcpServers: { "old-whatsapp": { type: "http", url: "https://old.example/mcp" } },
      } as const;

      const options = yield* Effect.gen(function* () {
        yield* (yield* BotStore.BotStore).insert(recorded);
        const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(recorded.threadId));
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
        const { mcpServers } = claudeMcpQueryOverrides({
          mcpSession: {
            environmentId: EnvironmentId.make("env-local"),
            threadId: recorded.threadId,
            providerSessionId: "mcp-spook",
            providerInstanceId: recorded.modelSelection.instanceId,
            endpoint: "http://127.0.0.1:3773/mcp/spook",
            authorizationHeader: "Bearer t3",
            browserToolsAvailable: false,
            tools: resolveAgentTools(settings, null),
          },
          readOnlySandbox: false,
        });
        return makeClaudeQueryOptions({
          modelSelection: recorded.modelSelection,
          nativeThreadId: "spook-native",
          resume: false,
          cwd: null,
          settings: CLAUDE_SETTINGS,
          botProfile: profile,
          ...(mcpServers === undefined ? {} : { mcpServers }),
        });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            BotStore.layer,
            BotFolders.layer,
            settingsLayer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          ).pipe(Layer.provide(config)),
        ),
        Effect.provideService(HostProcess.HomeDirectory, baseDir),
      );

      expect(Object.keys(options.mcpServers ?? {}).toSorted()).toEqual(["t3-code", "whatsapp"]);
      expect(options.mcpServers?.["whatsapp"]).toMatchObject({ url: whatsapp.url });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
