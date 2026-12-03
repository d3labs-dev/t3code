import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotFolders from "./BotFolders.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-haiku-4-5" };
const oldSessionId = "0b5c2a8e-1111-4c2d-9e57-7f0d3c1a2b01";
const otherSessionId = "0b5c2a8e-2222-4c2d-9e57-7f0d3c1a2b02";

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const orchestration = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-conversation-reset" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

it.effect(
  "resetting a Bot's conversation moves it, its scheduled tasks and its transcripts to a fresh thread",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-reset-" });
      const projectsDir = path.join(baseDir, ".claude", "projects", "-bot-folder");
      yield* fileSystem.makeDirectory(path.join(projectsDir, oldSessionId, "subagents"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(path.join(projectsDir, `${oldSessionId}.jsonl`), "{}\n");
      yield* fileSystem.writeFileString(path.join(projectsDir, `${otherSessionId}.jsonl`), "{}\n");

      let launches = 0;
      const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: (threadId, fields, filter) =>
          orchestrator.getThreadRecords(threadId, fields, filter),
        dispatch: (command) => orchestrator.dispatch(command),
        getThreadShell: (threadId) => orchestrator.getThreadShell(threadId),
      });
      const scheduledTasks = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            threads,
            Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          ),
        ),
      );
      const layer = BotService.layer.pipe(
        Layer.provideMerge(scheduledTasks),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
            BotStore.layerMemory,
            BotFolders.layer.pipe(
              Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, baseDir)),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
            ),
            ServerSettings.ServerSettingsService.layerTest(),
            threads,
            Layer.mock(ThreadSearch.ThreadSearch)({}),
            Layer.mock(ThreadLaunch.ThreadLaunchService)({
              launch: (input) =>
                Effect.gen(function* () {
                  launches += 1;
                  const threadId = ThreadId.make(`thread:bot:${launches}`);
                  yield* orchestrator.dispatch({
                    type: "thread.create",
                    commandId: input.commandId,
                    threadId,
                    projectId: input.projectId,
                    title: input.title,
                    modelSelection: input.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                    branch: null,
                    worktreePath:
                      input.workspaceStrategy.type === "existing_worktree"
                        ? input.workspaceStrategy.worktreePath
                        : null,
                    createdBy: input.createdBy,
                    creationSource: input.creationSource,
                    // Stands in for the Claude session the Bot's first conversation ran in.
                    ...(launches === 1
                      ? {
                          importedNativeThread: {
                            ref: {
                              driver: ProviderDriverKind.make("claudeAgent"),
                              nativeId: oldSessionId,
                              strength: "strong" as const,
                            },
                          },
                        }
                      : {}),
                  });
                  return { threadId, projection: {} as never, resumed: false };
                }).pipe(Effect.orDie),
            }),
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: (input) =>
                Effect.succeed({ project: { id: input.projectId }, created: true } as never),
              getByWorkspaceRoot: () => Effect.succeedNone,
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const { bot } = yield* bots.create({ name: "Kelsier", modelSelection });
        const oldThreadId = bot.threadId;
        const sideChatId = ThreadId.make("thread:side-chat");
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("side-chat"),
          sourceThreadId: oldThreadId,
          targetThreadId: sideChatId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });
        const oldShell = (yield* orchestrator.getThreadShell(oldThreadId))!;
        yield* tasks.upsert({
          id: ScheduledTaskId.make("bot-dream:kelsier"),
          title: "Kelsier memory consolidation",
          prompt: "Dream.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60 * 60_000 },
          projectId: oldShell.projectId,
          threadId: oldThreadId,
          threadMode: "continue",
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "server",
        });
        const folderContents = Effect.gen(function* () {
          const names = yield* fileSystem.readDirectory(bot.folderPath, { recursive: true });
          const files = yield* Effect.filter(names.toSorted(), (name) =>
            fileSystem
              .stat(path.join(bot.folderPath, name))
              .pipe(Effect.map((info) => info.type === "File")),
          );
          return yield* Effect.forEach(files, (name) =>
            fileSystem
              .readFileString(path.join(bot.folderPath, name))
              .pipe(Effect.map((text) => [name, text] as const)),
          );
        });
        const folderBefore = yield* folderContents;

        const reset = yield* bots.resetConversation({
          botId: bot.id,
          callerThreadId: undefined,
        });

        const newThreadId = reset.detail.bot.threadId;
        const newShell = yield* orchestrator.getThreadShell(newThreadId);
        expect(newThreadId).not.toBe(oldThreadId);
        expect(Option.getOrThrow(yield* bots.getBySlug(bot.slug)).threadId).toBe(newThreadId);
        expect(newShell).toMatchObject({
          title: "Kelsier",
          worktreePath: bot.folderPath,
          modelSelection,
          runtimeMode: oldShell.runtimeMode,
          interactionMode: oldShell.interactionMode,
        });
        expect(yield* orchestrator.getThreadShell(oldThreadId)).toBeNull();
        expect(yield* orchestrator.getThreadShell(sideChatId)).toBeNull();
        expect((yield* tasks.list()).tasks.map((task) => [task.id, task.threadId])).toEqual([
          ["bot-dream:kelsier", newThreadId],
        ]);
        expect(yield* fileSystem.readDirectory(projectsDir)).toEqual([`${otherSessionId}.jsonl`]);
        expect(folderBefore.map(([name]) => name)).toContain("SOUL.md");
        expect(yield* folderContents).toEqual(folderBefore);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.HomeDirectory, baseDir),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, orchestration))),
);
