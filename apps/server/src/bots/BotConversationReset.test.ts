import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type BotRecord,
  BotTaskId,
  CommandId,
  IsoDateTime,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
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
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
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

const agyModelSelection = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-3-flash",
};

const adapterFor = (selection: typeof modelSelection) =>
  ({
    instanceId: selection.instanceId,
    driver: ProviderDriverKind.make(selection.instanceId),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];
const database = SqlitePersistence.layerMemory;
const orchestration = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-conversation-reset" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapterFor(modelSelection),
      adapterFor(agyModelSelection),
    ]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

interface Harness {
  readonly bots: BotService.BotService["Service"];
  readonly store: BotStore.BotStore["Service"];
  readonly tasks: ScheduledTaskService.ScheduledTaskService["Service"];
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly projectsDir: string;
  readonly stateDir: string;
  readonly bot: BotRecord;
  readonly sideChatId: ThreadId;
}

/** BotService over the real orchestrator and scheduled tasks, with an idle Bot that has a side chat. */
const withBot = <A, E>(
  body: (harness: Harness) => Effect.Effect<A, E>,
  botModelSelection = modelSelection,
) =>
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
          ServerConfig.layerTest(baseDir, baseDir),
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
                            driver: ProviderDriverKind.make(input.modelSelection.instanceId),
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

    return yield* Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      const { bot } = yield* bots.create({ name: "Kelsier", modelSelection: botModelSelection });
      const sideChatId = ThreadId.make("thread:side-chat");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: bot.threadId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      return yield* body({
        bots,
        store: yield* BotStore.BotStore,
        tasks: yield* ScheduledTaskService.ScheduledTaskService,
        orchestrator,
        fileSystem,
        path,
        projectsDir,
        stateDir: (yield* ServerConfig.ServerConfig).stateDir,
        bot,
        sideChatId,
      });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.HomeDirectory, baseDir),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, orchestration)));

const startRun = (orchestrator: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`busy:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:busy:${threadId}`),
    text: "Keep working.",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });

/** The reset's failure, and the thread the Bot is on afterwards. */
const refusedReset = (harness: Harness, callerThreadId: ThreadId | undefined) =>
  Effect.gen(function* () {
    const error = yield* harness.bots
      .resetConversation({ botId: harness.bot.id, callerThreadId })
      .pipe(Effect.flip);
    const after = Option.getOrThrow(yield* harness.bots.getBySlug(harness.bot.slug));
    return { code: error.code, threadId: after.threadId };
  });

it.effect("a Bot can't reset its conversation from its own thread", () =>
  withBot((harness) =>
    Effect.gen(function* () {
      expect(yield* refusedReset(harness, harness.bot.threadId)).toEqual({
        code: "invalid_request",
        threadId: harness.bot.threadId,
      });
    }),
  ),
);

it.effect("a reset waits until the Bot and its side chats are idle", () =>
  withBot((harness) =>
    Effect.gen(function* () {
      yield* startRun(harness.orchestrator, harness.sideChatId);
      const whileSideChatWorks = yield* refusedReset(harness, undefined);
      yield* startRun(harness.orchestrator, harness.bot.threadId);
      const whileBotWorks = yield* refusedReset(harness, undefined);

      const refused = { code: "invalid_request", threadId: harness.bot.threadId };
      expect({ whileSideChatWorks, whileBotWorks }).toEqual({
        whileSideChatWorks: refused,
        whileBotWorks: refused,
      });
    }),
  ),
);

it.effect(
  "resetting a Bot's conversation moves it, its scheduled tasks and its transcripts to a fresh thread",
  () =>
    withBot(
      ({ bots, store, tasks, orchestrator, fileSystem, path, projectsDir, bot, sideChatId }) =>
        Effect.gen(function* () {
          const oldThreadId = bot.threadId;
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
          const { bot: lead } = yield* bots.create({ name: "Lead", modelSelection });
          const receivedTask = (id: string, status: "open" | "done") =>
            store.insertTask({
              kind: "bot",
              id: BotTaskId.make(id),
              requesterBotId: lead.id,
              targetBotId: bot.id,
              targetThreadId: oldThreadId,
              parentTaskId: null,
              brief: "Check the notes.",
              status,
              result: status === "done" ? "Checked." : null,
              createdAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
              closedAt: status === "done" ? IsoDateTime.make("2026-12-01T01:00:00.000Z") : null,
            });
          yield* receivedTask("task:open", "open");
          yield* receivedTask("task:done", "done");
          const iconRules = { working: [{ after: 5, icon: "🦊" }] };
          yield* bots.update({ botId: bot.id, iconRules });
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
          expect(reset.deletedThreadIds).toEqual([oldThreadId, sideChatId]);
          expect((yield* bots.listIconRules({}))[bot.id]).toEqual(iconRules);
          const taskThread = (id: string) =>
            store
              .getTask(BotTaskId.make(id))
              .pipe(Effect.map((task) => Option.getOrThrow(task).targetThreadId));
          expect({
            open: yield* taskThread("task:open"),
            done: yield* taskThread("task:done"),
          }).toEqual({ open: newThreadId, done: oldThreadId });
          expect((yield* tasks.list()).tasks.map((task) => [task.id, task.threadId])).toEqual([
            ["bot-dream:kelsier", newThreadId],
          ]);
          expect(yield* fileSystem.readDirectory(projectsDir)).toEqual([`${otherSessionId}.jsonl`]);
          expect(folderBefore.map(([name]) => name)).toContain("AGENTS.md");
          expect(yield* folderContents).toEqual(folderBefore);
        }),
    ),
);

it.effect(
  "resetting an Antigravity Bot deletes its old session's files and no other session's",
  () =>
    withBot(
      ({ bots, fileSystem, path, stateDir, bot }) =>
        Effect.gen(function* () {
          const { profile } = yield* resolveAntigravityInstanceDirectories(
            stateDir,
            agyModelSelection.instanceId,
          ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provideService(Path.Path, path));
          const appData = path.join(profile, "antigravity-acp");
          const sessionFiles = (sessionId: string) => [
            path.join("conversations", `${sessionId}.db`),
            path.join("brain", sessionId, "scratch", "notes.md"),
            path.join("annotations", `${sessionId}.pbtxt`),
          ];
          const files = [...sessionFiles(oldSessionId), ...sessionFiles(otherSessionId)];
          for (const file of files) {
            yield* fileSystem.makeDirectory(path.dirname(path.join(appData, file)), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(path.join(appData, file), "history\n");
          }

          yield* bots.resetConversation({ botId: bot.id, callerThreadId: undefined });

          const kept = yield* Effect.forEach(files, (file) =>
            fileSystem
              .exists(path.join(appData, file))
              .pipe(Effect.map((exists) => [file, exists])),
          );
          expect(kept).toEqual([
            ...sessionFiles(oldSessionId).map((file) => [file, false]),
            ...sessionFiles(otherSessionId).map((file) => [file, true]),
          ]);
          expect(yield* fileSystem.exists(path.join(appData, "brain", oldSessionId))).toBe(false);
        }),
      agyModelSelection,
    ),
);
