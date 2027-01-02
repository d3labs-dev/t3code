import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotAvatarReference,
  type BotError,
  type BotRecord,
  BotSlug,
  BotTaskId,
} from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  botContextRecord,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BotFolders from "./BotFolders.ts";
import {
  layerBotFolderSkills,
  layerBotHarnessResolver,
  resolveBotHarnessProfile,
} from "./BotHarnessProfile.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const at = DateTime.makeUnsafe("2026-11-26T00:00:00.000Z");

const completedCompaction = (threadId: ThreadId, id: string): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make(`run:${id}`),
  nodeId: NodeId.make(`node:${id}`),
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  type: "compaction",
  driver: null,
  status: "completed",
  title: "Context compacted",
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-4-5",
};

interface FakeThread {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly relationshipToParent: OrchestrationV2ThreadShell["lineage"]["relationshipToParent"];
  parentThreadId: ThreadId | null;
  status: OrchestrationV2ThreadShell["status"];
  activeRunId: RunId | null;
  modelSelection: ModelSelection;
  runtimeMode: OrchestrationV2ThreadShell["runtimeMode"];
  readonly messages: Array<OrchestrationV2ConversationMessage>;
  /** Shell fields a test sets beyond the ones above. */
  shell: Partial<OrchestrationV2ThreadShell>;
}

const message = (input: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdBy: OrchestrationV2Actor;
  readonly senderThreadId?: ThreadId | undefined;
}): OrchestrationV2ConversationMessage => ({
  createdBy: input.createdBy,
  creationSource: "web",
  ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
  id: MessageId.make(input.id),
  threadId: input.threadId,
  runId: input.runId,
  nodeId: null,
  role: input.role,
  text: input.text,
  attachments: [],
  streaming: false,
  createdAt: at,
  updatedAt: at,
});

const mentioning = (
  input: Parameters<typeof message>[0] & { readonly guest?: boolean },
  bot: BotRecord,
): OrchestrationV2ConversationMessage => {
  const record = botContextRecord(bot);
  return {
    ...message({
      ...input,
      text: input.text.replace("@", formatComposerContextReference(record)),
    }),
    context: {
      version: 1,
      records: [record],
      ...(input.guest === true
        ? {
            guest: {
              guestMessageId: GuestMessageId.make("guest-1"),
              name: "Sam",
              text: input.text,
            },
          }
        : {}),
    },
  };
};

const messageUpdated = (
  payload: OrchestrationV2ConversationMessage,
): OrchestrationV2DomainEvent => ({
  id: EventId.make("event"),
  threadId: payload.threadId,
  occurredAt: at,
  type: "message.updated",
  payload,
});

const runRecord = (
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  startedAt: OrchestrationV2Run["startedAt"] = at,
): OrchestrationV2Run => ({
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${runId}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: at,
  startedAt,
  completedAt: at,
  checkpointId: null,
  contextHandoffId: null,
});

const runUpdated = (
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
  startedAt: OrchestrationV2Run["startedAt"] = at,
): OrchestrationV2DomainEvent => ({
  id: EventId.make("event"),
  threadId,
  runId,
  occurredAt: at,
  type: "run.updated",
  payload: runRecord(threadId, runId, status, startedAt),
});

/** The user pressed Stop in `threadId`. */
const userStopped = (threadId: ThreadId): OrchestrationV2DomainEvent => {
  const runId = RunId.make("run:stopped");
  return {
    id: EventId.make("event"),
    threadId,
    runId,
    occurredAt: at,
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make("item:stop"),
      threadId,
      runId,
      nodeId: NodeId.make("node:stop"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Interrupt requested",
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "run_interrupt_request",
      message: RUN_STOPPED_BY_USER_REASON,
    },
  };
};

/** A PNG header is all a Bot avatar check reads; `padding` grows the file past it. */
const pngAvatar = (side: number, padding = 0) => {
  const bytes = new Uint8Array(24 + padding);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, side);
  new DataView(bytes.buffer).setUint32(20, side);
  return { bytes, dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` };
};

const makeHarness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bots-" });
  const home = path.join(baseDir, "home");
  yield* fileSystem.makeDirectory(path.join(home, ".claude"), { recursive: true });
  const sent = yield* Queue.unbounded<ThreadManagement.ThreadManagementSendInput>();
  /** Every send, replays included, so a repeated wake shows even when its command id replays. */
  const sendCalls: Array<ThreadManagement.ThreadManagementSendInput> = [];
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  /** Every shell read, so a test can wait for a roster rebuild to have read its threads. */
  const shellReads = yield* Queue.unbounded<ThreadId>();
  const threads = new Map<ThreadId, FakeThread>();
  const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const bootstraps: Array<ProjectService.ProjectBootstrapInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let backingProjectId: ProjectId | null = null;
  const runsByCommandId = new Map<string, RunId>();
  /** Runs a test set; any other run reads as running since `at`. */
  const runs = new Map<RunId, OrchestrationV2Run>();
  const turnItems: Array<OrchestrationV2TurnItem> = [];
  /** Runs once, after the next delivery and before `sendToThread` returns. */
  let afterNextSend: ((runId: RunId) => Effect.Effect<void>) | null = null;
  let counter = 0;
  const nextId = (prefix: string) => `${prefix}:${++counter}`;

  const addThread = (
    title: string,
    relationshipToParent: FakeThread["relationshipToParent"] = null,
    threadModelSelection: ModelSelection = modelSelection,
    runtimeMode: OrchestrationV2ThreadShell["runtimeMode"] = "full-access",
  ) => {
    const threadId = ThreadId.make(nextId("thread"));
    threads.set(threadId, {
      projectId: backingProjectId ?? ProjectId.make("project:repo"),
      title,
      relationshipToParent,
      parentThreadId: null,
      status: "idle",
      activeRunId: null,
      modelSelection: threadModelSelection,
      runtimeMode,
      messages: [],
      shell: {},
    });
    return threadId;
  };

  const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        Queue.offerUnsafe(shellReads, threadId);
        const thread = threads.get(threadId);
        return thread === undefined
          ? null
          : ({
              id: threadId,
              projectId: thread.projectId,
              title: thread.title,
              status: thread.status,
              activeRunId: thread.activeRunId,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              pendingRequests: [],
              lineage: {
                relationshipToParent: thread.relationshipToParent,
                parentThreadId: thread.parentThreadId,
              },
              ...thread.shell,
            } as never);
      }),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.sync(() => {
        const thread = threads.get(threadId)!;
        const { messageIds, messageRunIds, messageRoles, runIds } = filter ?? {};
        return {
          runs:
            runIds === undefined
              ? [...runs.values()].filter((run) => run.threadId === threadId)
              : runIds.map((runId) => runs.get(runId) ?? runRecord(threadId, runId, "running")),
          thread: { title: thread.title },
          messages: thread.messages.filter(
            (candidate) =>
              (messageIds === undefined || messageIds.includes(candidate.id)) &&
              (messageRunIds === undefined ||
                (candidate.runId !== null && messageRunIds.includes(candidate.runId))) &&
              (messageRoles === undefined || messageRoles.includes(candidate.role)),
          ),
          turnItems: [],
          runtimeRequests: [],
        } as never;
      }),
    // Like the server's command receipts, a repeated command id replays its first result.
    sendToThread: (input) =>
      Effect.gen(function* () {
        sendCalls.push(input);
        const replayed = runsByCommandId.get(input.commandId);
        if (replayed !== undefined) return { run: { id: replayed } } as never;
        const runId = RunId.make(nextId("run"));
        runsByCommandId.set(input.commandId, runId);
        threads.get(input.threadId)?.messages.push(
          message({
            id: input.messageId,
            threadId: input.threadId,
            runId,
            role: "user",
            text: input.text,
            createdBy: input.createdBy,
            senderThreadId: input.senderThreadId,
          }),
        );
        yield* Queue.offer(sent, input);
        const hook = afterNextSend;
        afterNextSend = null;
        if (hook !== null) yield* hook(runId);
        return { run: { id: runId } } as never;
      }),
    dispatch: (command) =>
      Effect.gen(function* () {
        dispatched.push(command);
        const thread = "threadId" in command ? threads.get(command.threadId) : undefined;
        if (
          command.type === "thread.model-selection.set" &&
          thread?.activeRunId != null &&
          thread.modelSelection.instanceId !== command.modelSelection.instanceId
        ) {
          return yield* new Orchestrator.OrchestratorProviderSelectionBusyError({
            commandId: command.commandId,
            threadId: command.threadId,
          });
        }
        if (command.type === "thread.model-selection.set" && thread !== undefined) {
          thread.modelSelection = command.modelSelection;
        }
        if (command.type === "thread.runtime-mode.set" && thread !== undefined) {
          thread.runtimeMode = command.runtimeMode;
        }
        return {} as never;
      }),
    // The projection holds a run's latest state before its event reaches subscribers.
    streamDomainEvents: Stream.fromQueue(events).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.type !== "run.updated") return;
          const run = event.payload;
          const ordinal =
            runs.get(run.id)?.ordinal ??
            [...runs.values()].filter(({ threadId }) => threadId === run.threadId).length + 1;
          runs.set(run.id, { ...run, ordinal });
        }),
      ),
    ),
  });

  const launchLayer = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Effect.sync(() => {
        launches.push(input);
        return {
          threadId: addThread(input.title, null, input.modelSelection, input.runtimeMode),
          projection: {} as never,
          resumed: false,
        };
      }),
  });

  const projectsLayer = Layer.mock(ProjectService.ProjectService)({
    bootstrap: (input) =>
      Effect.sync(() => {
        bootstraps.push(input);
        backingProjectId ??= input.projectId;
        return { project: { id: backingProjectId }, created: true } as never;
      }),
    getByWorkspaceRoot: () =>
      Effect.sync(() =>
        backingProjectId === null ? Option.none() : Option.some({ id: backingProjectId } as never),
      ),
  });

  const schedulerPasses = new Map<string, Effect.Effect<void>>();
  const layer = BotService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, runDueWork: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              schedulerPasses.set(
                name,
                runDueWork.pipe(Effect.provideContext(context), Effect.orDie),
              );
            }),
        }),
        BotStore.layerMemory,
        BotFolders.layer.pipe(
          Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
          Layer.provide(NodeCrypto.layer),
        ),
        projectsLayer,
        launchLayer,
        threadsLayer,
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  turnItems: turnItems.filter(
                    (item) =>
                      item.threadId === threadId &&
                      (filter?.turnItemTypes?.includes(item.type) ?? true) &&
                      (filter?.turnItemStatuses?.includes(item.status) ?? true),
                  ),
                }) as never,
            ),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.ServerSettingsService.layerTest(),
        ServerConfig.layerTest(baseDir, baseDir),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

  /**
   * Events are handled in order, so once this sentinel mention reaches the Bot every earlier event
   * is done. Returns what reached Bots before it.
   */
  const sentUntilFlushed = (bot: BotRecord) =>
    Effect.gen(function* () {
      const sentinelThreadId = addThread("Sentinel");
      yield* Queue.offer(
        events,
        messageUpdated(
          mentioning(
            {
              id: nextId("message"),
              threadId: sentinelThreadId,
              runId: RunId.make(nextId("run")),
              role: "user",
              text: "Sentinel for @.",
              createdBy: "user",
            },
            bot,
          ),
        ),
      );
      const earlier: Array<ThreadManagement.ThreadManagementSendInput> = [];
      for (;;) {
        const wake = yield* Queue.take(sent);
        if (wake.threadId === bot.threadId && wake.senderThreadId === sentinelThreadId) {
          return earlier;
        }
        earlier.push(wake);
      }
    });
  const flushReactor = (bot: BotRecord) =>
    sentUntilFlushed(bot).pipe(Effect.map((earlier) => assert.deepStrictEqual(earlier, [])));

  return {
    baseDir,
    home,
    sent,
    sendCalls,
    events,
    shellReads,
    threads,
    runs,
    turnItems,
    afterNextSend: (hook: (runId: RunId) => Effect.Effect<void>) => {
      afterNextSend = hook;
    },
    launches,
    bootstraps,
    dispatched,
    addThread,
    nextId,
    sentUntilFlushed,
    flushReactor,
    /** One pass of the server scheduler's stale-task check, as the 5-second tick runs it. */
    staleTaskPass: Effect.suspend(() => schedulerPasses.get("bot-stale-tasks") ?? Effect.void),
    layer,
  };
});

type Harness = Effect.Success<typeof makeHarness>;

const withBots = <A, E>(
  body: (
    harness: Harness,
    bots: BotService.BotService["Service"],
    store: BotStore.BotStore["Service"],
  ) => Effect.Effect<
    A,
    E,
    | Scope.Scope
    | FileSystem.FileSystem
    | Path.Path
    | BotStore.BotStore
    | BotFolders.BotFolders
    | ProjectionStore.ProjectionStoreV2
    | ServerConfig.ServerConfig
  >,
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    return yield* Effect.gen(function* () {
      return yield* body(harness, yield* BotService.BotService, yield* BotStore.BotStore);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.provide(NodeServices.layer));

it.effect("creates bots with unique slugs, one primary, an idle thread and seeded documents", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const updates = yield* bots.subscribeList({}).pipe(Stream.toQueue({ capacity: "unbounded" }));
      assert.deepStrictEqual(yield* Queue.take(updates), {
        bots: [],
        backingProjectId: null,
        groups: [],
      });

      const engineer = (yield* bots.create({
        name: "Engineer",
        modelSelection,
        role: "Ships code",
      })).bot;
      assert.strictEqual(engineer.slug, "engineer");
      assert.isTrue(engineer.isPrimary);
      assert.strictEqual(engineer.runtimeMode, "full-access");
      assert.strictEqual(engineer.systemPromptMode, "custom");
      assert.strictEqual(engineer.folderPath, path.join(harness.baseDir, "bots", engineer.id));
      const afterCreate = yield* Queue.take(updates);
      assert.lengthOf(afterCreate.bots, 1);
      assert.isNotNull(afterCreate.backingProjectId);
      const { backingProjectId } = yield* bots.list({});
      assert.strictEqual(afterCreate.backingProjectId, backingProjectId);

      assert.deepStrictEqual(
        harness.bootstraps.map(({ title, workspaceRoot }) => ({ title, workspaceRoot })),
        [{ title: "Bots", workspaceRoot: path.join(harness.baseDir, "bots") }],
      );
      const [launch] = harness.launches;
      assert.deepStrictEqual(launch?.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: engineer.folderPath,
      });
      assert.isUndefined(launch?.initialMessage);
      assert.strictEqual(launch?.projectId, backingProjectId);
      assert.deepStrictEqual(
        harness.dispatched.map((command) => [
          command.type,
          "threadId" in command ? command.threadId : null,
        ]),
        [["thread.bot-captain.ensure", engineer.threadId]],
      );

      const second = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      assert.strictEqual(second.slug, "engineer-2");
      assert.isFalse(second.isPrimary);

      const conflict = yield* bots
        .create({ name: "Other", slug: BotSlug.make("engineer"), modelSelection })
        .pipe(Effect.flip);
      assert.strictEqual(conflict.code, "slug_conflict");

      const writer = yield* bots.create({
        name: "Writer",
        modelSelection,
        isPrimary: true,
        documents: { soul: "I write release notes.", now: "- Draft the 2.0 notes." },
      });
      assert.strictEqual(writer.documents.soul, "I write release notes.");
      assert.strictEqual(writer.documents.now, "- Draft the 2.0 notes.");
      assert.include(writer.documents.memory, "# Memory");
      assert.strictEqual((yield* bots.get({ botId: engineer.id })).documents.now, "");
      const roster = yield* bots.list({});
      assert.deepStrictEqual(
        roster.bots.map(({ bot, status }) => [bot.slug, bot.isPrimary, status]),
        [
          ["engineer", false, "idle"],
          ["engineer-2", false, "idle"],
          ["writer", true, "idle"],
        ],
      );

      harness.threads.get(engineer.threadId)!.status = "running";
      harness.threads.get(second.threadId)!.status = "failed";
      assert.deepStrictEqual(
        (yield* bots.list({})).bots.map(({ status }) => status),
        ["working", "error", "idle"],
      );

      const engineerFolder = engineer.folderPath;
      assert.include((yield* bots.get({ botId: engineer.id })).documents.soul, "Ships code");
      const agentsFile = yield* fileSystem.readFileString(path.join(engineerFolder, "AGENTS.md"));
      assert.include(agentsFile, "`notes/`");
      assert.notInclude(agentsFile, "You are");
      assert.isTrue(yield* fileSystem.exists(path.join(engineerFolder, "notes")));
      assert.deepStrictEqual((yield* fileSystem.readDirectory(engineerFolder)).toSorted(), [
        "AGENTS.md",
        "notes",
      ]);
    }),
  ),
);

it.effect(
  "makes each Bot's thread a captain and rewrites its AGENTS.md on start, without recreating a deleted folder",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scout = (yield* bots.create({ name: "Scout", modelSelection })).bot;
        const agentsPath = path.join(scout.folderPath, "AGENTS.md");
        const current = yield* fileSystem.readFileString(agentsPath);
        yield* fileSystem.writeFileString(
          agentsPath,
          "# Scout\n\nYou are Scout, a persistent T3 Code Bot.\n",
        );
        const gone = (yield* bots.create({ name: "Gone", modelSelection })).bot;
        yield* fileSystem.remove(gone.folderPath, { recursive: true });
        harness.dispatched.length = 0;
        yield* bots.start();
        assert.strictEqual(yield* fileSystem.readFileString(agentsPath), current);
        assert.isFalse(yield* fileSystem.exists(gone.folderPath));
        // Bots made before their chats were captains become captains here.
        assert.deepStrictEqual(
          harness.dispatched.flatMap((command) =>
            command.type === "thread.bot-captain.ensure" ? [command.threadId] : [],
          ),
          [scout.threadId, gone.threadId],
        );
      }),
    ),
);

it.effect(
  "updates a bot and its thread, archives it, and deletes it while keeping its folder and cancelling its tasks",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scout = (yield* bots.create({ name: "Scout", modelSelection })).bot;
        const planner = (yield* bots.create({ name: "Planner", modelSelection })).bot;
        harness.dispatched.length = 0;

        const updated = yield* bots.update({
          botId: scout.id,
          name: "Researcher",
          runtimeMode: "approval-required",
          documents: { memory: "# Memory\n\n- Prefers primary sources." },
          muted: true,
        });
        assert.strictEqual(updated.bot.name, "Researcher");
        assert.strictEqual(updated.bot.slug, "researcher");
        assert.strictEqual(updated.bot.folderPath, scout.folderPath);
        assert.isTrue(updated.bot.muted);
        assert.include(updated.documents.memory, "Prefers primary sources.");
        assert.deepStrictEqual(
          harness.dispatched.map((command) => [
            command.type,
            "threadId" in command ? command.threadId : null,
          ]),
          [
            ["thread.metadata.update", scout.threadId],
            ["thread.runtime-mode.set", scout.threadId],
          ],
        );
        assert.strictEqual(
          "worktreePath" in harness.dispatched[0]!
            ? harness.dispatched[0]!.worktreePath
            : undefined,
          undefined,
        );

        yield* bots.update({ botId: planner.id, isPrimary: true });
        assert.deepStrictEqual(
          (yield* bots.list({})).bots.map(({ bot }) => [bot.slug, bot.isPrimary]),
          [
            ["researcher", false],
            ["planner", true],
          ],
        );

        const archived = yield* bots.update({ botId: scout.id, archived: true });
        assert.isNotNull(archived.bot.archivedAt);
        assert.deepStrictEqual(
          (yield* bots.list({})).bots.map(({ bot }) => bot.slug),
          ["planner"],
        );
        assert.lengthOf((yield* bots.list({ includeArchived: true })).bots, 2);
        assert.isNull((yield* bots.update({ botId: scout.id, archived: false })).bot.archivedAt);

        const handTask = bots
          .createTask({ fromBotId: planner.id, to: updated.bot.slug, brief: "Find sources." })
          .pipe(Effect.map(({ task }) => task.id));
        yield* handTask;
        yield* store.closeTask({
          taskId: yield* handTask,
          from: ["open"],
          status: "blocked",
          result: "The run failed.",
          closedAt: "2026-11-26T00:00:00.000Z",
        });

        assert.deepStrictEqual(yield* bots.delete({ botId: scout.id }), { botId: scout.id });
        assert.deepStrictEqual(
          (yield* bots.listTasks({ botId: planner.id })).tasks.map(({ status }) => status),
          ["cancelled", "cancelled"],
        );
        assert.deepStrictEqual(
          harness.dispatched
            .filter((command) => command.type !== "thread.awaited-bot-tasks.set")
            .slice(-1)
            .map((command) => [command.type, "threadId" in command ? command.threadId : null]),
          [["thread.delete", scout.threadId]],
        );
        assert.strictEqual(
          (yield* bots.get({ botId: scout.id }).pipe(Effect.flip)).code,
          "bot_not_found",
        );
        assert.isTrue(yield* fileSystem.exists(path.join(scout.folderPath, "notes")));
      }),
    ),
);

it.effect(
  "updates a bot's handle without moving its folder, even while active, and rejects duplicate slugs",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const chief = (yield* bots.create({ name: "Chief of Staff", modelSelection })).bot;
        const designer = (yield* bots.create({ name: "Design", modelSelection })).bot;

        harness.threads.get(chief.threadId)!.status = "running";
        const renamed = (yield* bots.update({
          botId: chief.id,
          name: "Kelsier",
          role: "Chief of Staff",
        })).bot;
        assert.strictEqual(renamed.slug, "kelsier");
        assert.strictEqual(renamed.folderPath, chief.folderPath);

        const explicit = (yield* bots.update({ botId: designer.id, slug: BotSlug.make("shallan") }))
          .bot;
        assert.strictEqual(explicit.slug, "shallan");
        assert.strictEqual(explicit.folderPath, designer.folderPath);

        const conflict = yield* bots
          .update({ botId: designer.id, slug: BotSlug.make("kelsier") })
          .pipe(Effect.flip);
        assert.strictEqual(conflict.code, "slug_conflict");
      }),
    ),
);

it.effect(
  "reports the model and runtime mode its thread runs on, including ones set in the Bot's chat",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const bot = (yield* bots.create({ name: "Scout", modelSelection })).bot;
        yield* bots.start();
        const updates = yield* bots
          .subscribeList({})
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        yield* Queue.take(updates);

        const pickedInChat: ModelSelection = {
          instanceId: modelSelection.instanceId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        };
        const thread = harness.threads.get(bot.threadId)!;
        thread.modelSelection = pickedInChat;
        thread.runtimeMode = "approval-required";
        yield* Queue.offer(harness.events, {
          id: EventId.make("event"),
          threadId: bot.threadId,
          occurredAt: at,
          type: "thread.model-selection-updated",
          payload: {} as never,
        });

        const reported = (yield* bots.get({ botId: bot.id })).bot;
        assert.deepStrictEqual(reported.modelSelection, pickedInChat);
        assert.strictEqual(reported.runtimeMode, "approval-required");
        assert.deepStrictEqual(
          (yield* Queue.take(updates)).bots[0]?.bot.modelSelection,
          pickedInChat,
        );

        yield* bots.update({ botId: bot.id, runtimeMode: bot.runtimeMode });
        assert.deepInclude(
          harness.dispatched.map((command) => [
            command.type,
            "threadId" in command ? command.threadId : null,
          ]),
          ["thread.runtime-mode.set", bot.threadId],
        );
      }),
    ),
);

it.effect(
  "stores an uploaded avatar as a file in the Bot's folder and keeps only its reference",
  () =>
    withBots((_harness, bots) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const avatarFiles = (folderPath: string) =>
          fileSystem
            .readDirectory(folderPath)
            .pipe(Effect.map((names) => names.filter((name) => name.startsWith("avatar-")).sort()));
        const first = pngAvatar(128);
        const second = pngAvatar(64);

        const created = (yield* bots.create({
          name: "Painter",
          modelSelection,
          icon: first.dataUrl,
        })).bot;
        assert.match(created.icon, /^avatar:[\da-f]{64}\.png$/);
        const firstAvatar = BotAvatarReference.make(created.icon);
        const firstPath = yield* bots.avatarPath({ botId: created.id, avatar: firstAvatar });
        assert.strictEqual(
          firstPath,
          path.join(created.folderPath, `avatar-${created.icon.slice("avatar:".length)}`),
        );
        assert.deepStrictEqual(yield* fileSystem.readFile(firstPath!), first.bytes);
        assert.strictEqual((yield* bots.list({})).bots[0]?.bot.icon, created.icon);

        const sameImage = yield* bots.update({ botId: created.id, icon: first.dataUrl });
        assert.strictEqual(sameImage.bot.icon, created.icon);
        const kept = yield* bots.update({ botId: created.id, icon: created.icon });
        assert.strictEqual(kept.bot.icon, created.icon);

        const replaced = (yield* bots.update({ botId: created.id, icon: second.dataUrl })).bot;
        assert.notStrictEqual(replaced.icon, created.icon);
        assert.deepStrictEqual(yield* avatarFiles(created.folderPath), [
          `avatar-${replaced.icon.slice("avatar:".length)}`,
        ]);
        assert.isNull(yield* bots.avatarPath({ botId: created.id, avatar: firstAvatar }));

        const stale = yield* bots
          .update({ botId: created.id, icon: created.icon })
          .pipe(Effect.flip);
        assert.strictEqual(stale.code, "invalid_request");
        const foreign = yield* bots
          .create({ name: "Copycat", modelSelection, icon: replaced.icon })
          .pipe(Effect.flip);
        assert.strictEqual(foreign.code, "invalid_request");

        for (const icon of [
          "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          `data:image/png;base64,${Buffer.from("not an image").toString("base64")}`,
          pngAvatar(128, 512 * 1024).dataUrl,
        ]) {
          const rejected = yield* bots.update({ botId: created.id, icon }).pipe(Effect.flip);
          assert.strictEqual(rejected.code, "invalid_request");
        }
        assert.strictEqual((yield* bots.get({ botId: created.id })).bot.icon, replaced.icon);

        const emoji = (yield* bots.update({ botId: created.id, icon: "🦊" })).bot;
        assert.strictEqual(emoji.icon, "🦊");
        assert.deepStrictEqual(yield* avatarFiles(created.folderPath), []);
      }),
    ),
);

it.effect(
  "stores icon rule images beside the icon, serves and keeps them, and rejects rules it can't hold",
  () =>
    withBots((_harness, bots) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const focused = pngAvatar(32);
        const tired = pngAvatar(48);
        const created = (yield* bots.create({
          name: "Moody",
          modelSelection,
          icon: "🦊",
          iconRules: {
            working: [
              { after: 30, icon: tired.dataUrl },
              { after: 0, icon: focused.dataUrl },
            ],
            idle: [],
          },
        })).bot;
        const stored = (yield* bots.listIconRules({}))[created.id];
        assert.deepStrictEqual(Object.keys(stored ?? {}), ["working"]);
        assert.deepStrictEqual(
          stored?.working?.map((step) => step.after),
          [0, 30],
        );
        const [focusedAvatar, tiredAvatar] = (stored?.working ?? []).map((step) =>
          BotAvatarReference.make(step.icon),
        );
        assert.deepStrictEqual(
          yield* fileSystem.readFile(
            (yield* bots.avatarPath({ botId: created.id, avatar: focusedAvatar! }))!,
          ),
          focused.bytes,
        );
        assert.deepStrictEqual(
          yield* fileSystem.readFile(
            (yield* bots.avatarPath({ botId: created.id, avatar: tiredAvatar! }))!,
          ),
          tired.bytes,
        );

        yield* bots.update({ botId: created.id, icon: pngAvatar(64).dataUrl });
        assert.isNotNull(yield* bots.avatarPath({ botId: created.id, avatar: tiredAvatar! }));

        const kept = { working: [{ after: 30, icon: tiredAvatar! }] };
        yield* bots.update({ botId: created.id, iconRules: kept });
        assert.isNull(yield* bots.avatarPath({ botId: created.id, avatar: focusedAvatar! }));
        assert.isNotNull(yield* bots.avatarPath({ botId: created.id, avatar: tiredAvatar! }));

        for (const iconRules of [
          { sleepy: [{ after: 0, icon: "🥱" }] },
          {
            idle: [
              { after: 5, icon: "🥱" },
              { after: 5, icon: "😴" },
            ],
          },
          { idle: Array.from({ length: 13 }, (_, after) => ({ after, icon: "😴" })) },
        ]) {
          const rejected = yield* bots.update({ botId: created.id, iconRules }).pipe(Effect.flip);
          assert.strictEqual(rejected.code, "invalid_request");
        }
        assert.deepStrictEqual((yield* bots.listIconRules({}))[created.id], kept);

        yield* bots.update({ botId: created.id, iconRules: {} });
        assert.deepStrictEqual(yield* bots.listIconRules({}), {});
        assert.isNull(yield* bots.avatarPath({ botId: created.id, avatar: tiredAvatar! }));
      }),
    ),
);

it.effect(
  "reports when each Bot's avatar state began and whether its reply is unread, sending only changes",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const bot = (yield* bots.create({ name: "Scout", modelSelection })).bot;
        const thread = harness.threads.get(bot.threadId)!;
        const minute = (minutes: number) => DateTime.add(at, { minutes });
        const seconds = (minutes: number) => DateTime.toEpochMillis(minute(minutes)) / 1000;
        const blockingRequest = (minutes: number) => ({
          id: RuntimeRequestId.make("request"),
          kind: "user_input" as const,
          createdAt: minute(minutes),
          blocking: true,
        });
        const card = (minutes: number) => ({
          id: RuntimeRequestId.make("card"),
          kind: "card" as const,
          createdAt: minute(minutes),
          blocking: false,
        });
        const replied = { latestRunCompletedAt: minute(10), lastVisitedAt: minute(5) };
        // A Bot's chat is a captain, so its latest result is the last turn that showed the user something.
        const quietAfterReplyAt = (minutes: number) => ({
          latestRunQuiet: true,
          lastResultAt: minute(minutes),
        });
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly status: FakeThread["status"];
          readonly shell: Partial<OrchestrationV2ThreadShell>;
          readonly expected: { readonly status: string; readonly since: number; unread: boolean };
        }> = [
          {
            name: "never ran",
            status: "idle",
            shell: {},
            expected: { status: "idle", since: Date.parse(bot.createdAt) / 1000, unread: false },
          },
          {
            name: "queued",
            status: "queued",
            shell: { latestRunRequestedAt: minute(1), activityRunStartedAt: null },
            expected: { status: "working", since: seconds(1), unread: false },
          },
          {
            name: "running after queued",
            status: "running",
            shell: { latestRunRequestedAt: minute(1), activityRunStartedAt: minute(3) },
            expected: { status: "working", since: seconds(1), unread: false },
          },
          {
            name: "woken mid-run",
            status: "queued",
            shell: { latestRunRequestedAt: minute(8), activityRunStartedAt: minute(3) },
            expected: { status: "working", since: seconds(3), unread: false },
          },
          {
            name: "waiting on the user",
            status: "running",
            shell: { activityRunStartedAt: minute(3), pendingRequests: [blockingRequest(7)] },
            expected: { status: "waiting", since: seconds(7), unread: false },
          },
          {
            name: "failed",
            status: "failed",
            shell: replied,
            expected: { status: "error", since: seconds(10), unread: false },
          },
          {
            name: "replied since the last visit",
            status: "completed",
            shell: replied,
            expected: { status: "idle", since: seconds(10), unread: true },
          },
          {
            name: "reply read",
            status: "completed",
            shell: { ...replied, lastVisitedAt: minute(12) },
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "thread never visited",
            status: "completed",
            shell: { ...replied, lastVisitedAt: null },
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "ended without messaging the user after the last reply was read",
            status: "completed",
            shell: { ...replied, ...quietAfterReplyAt(3) },
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "marked unread after a turn that messaged nobody",
            status: "completed",
            shell: {
              ...replied,
              ...quietAfterReplyAt(3),
              lastVisitedAt: DateTime.subtract(minute(10), { milliseconds: 1 }),
            },
            expected: { status: "idle", since: seconds(10), unread: true },
          },
          {
            name: "waiting on a card the user can leave for later",
            status: "completed",
            shell: { ...replied, ...quietAfterReplyAt(3), pendingRequests: [card(4)] },
            expected: { status: "waiting", since: seconds(4), unread: false },
          },
          {
            name: "interrupted after a reply",
            status: "interrupted",
            shell: replied,
            expected: { status: "idle", since: seconds(10), unread: true },
          },
        ];
        for (const { name, status, shell, expected } of cases) {
          thread.status = status;
          thread.shell = shell;
          const entry = (yield* bots.list({})).bots[0]!;
          assert.deepStrictEqual(
            { status: entry.status, since: entry.since, unread: entry.unread === true },
            expected,
            name,
          );
        }

        yield* bots.start();
        thread.status = "completed";
        thread.shell = replied;
        const threadEvent = (type: "thread.model-selection-updated" | "thread.marked-unread") =>
          Queue.offer(harness.events, {
            id: EventId.make("event"),
            threadId: bot.threadId,
            occurredAt: at,
            type,
            payload: {} as never,
          });
        const updates = yield* bots
          .subscribeList({})
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        assert.isTrue((yield* Queue.take(updates)).bots[0]?.unread);

        yield* Queue.takeAll(harness.shellReads);
        yield* threadEvent("thread.model-selection-updated");
        assert.strictEqual(yield* Queue.take(harness.shellReads), bot.threadId);
        thread.shell = { ...replied, lastVisitedAt: minute(12) };
        yield* Queue.offer(harness.events, {
          id: EventId.make("event"),
          threadId: bot.threadId,
          occurredAt: at,
          type: "thread.visit-recorded",
          payload: { lastVisitedAt: minute(12) },
        });
        assert.isUndefined((yield* Queue.take(updates)).bots[0]?.unread);

        thread.shell = replied;
        yield* threadEvent("thread.marked-unread");
        assert.isTrue((yield* Queue.take(updates)).bots[0]?.unread);

        const cardEvent = (status: "pending" | "resolved") =>
          Queue.offer(harness.events, {
            id: EventId.make("event"),
            threadId: bot.threadId,
            occurredAt: at,
            type: "runtime-request.updated",
            payload: {
              id: RuntimeRequestId.make("card"),
              nodeId: NodeId.make("node:card"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "card",
              status,
              responseCapability: { type: "message" },
              createdAt: minute(13),
              resolvedAt: status === "pending" ? null : minute(14),
            },
          });
        thread.shell = { ...replied, lastVisitedAt: minute(12) };
        yield* threadEvent("thread.model-selection-updated");
        assert.isUndefined((yield* Queue.take(updates)).bots[0]?.unread);
        thread.shell = { ...replied, lastVisitedAt: minute(12), pendingRequests: [card(13)] };
        yield* cardEvent("pending");
        assert.strictEqual((yield* Queue.take(updates)).bots[0]?.status, "waiting");
        thread.shell = { ...replied, lastVisitedAt: minute(12) };
        yield* cardEvent("resolved");
        assert.isUndefined((yield* Queue.take(updates)).bots[0]?.unread);
      }),
    ),
);

it.effect(
  "keeps a Bot's working clock through a short break and restarts it after a long one",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const bot = (yield* bots.create({ name: "Scout", modelSelection })).bot;
        const thread = harness.threads.get(bot.threadId)!;
        const minute = (minutes: number) => DateTime.add(at, { minutes });
        const seconds = (minutes: number) => DateTime.toEpochMillis(minute(minutes)) / 1000;
        yield* bots.start();
        const updates = yield* bots
          .subscribeList({})
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        yield* Queue.take(updates);

        const runs = [
          { id: RunId.make("run-a"), requested: 0, completed: 120 },
          { id: RunId.make("run-b"), requested: 125, completed: 130 },
          { id: RunId.make("run-c"), requested: 150, completed: 160 },
        ];
        const workingSince = [0, 0, 150];
        for (const [index, run] of runs.entries()) {
          const record = (status: OrchestrationV2Run["status"]): OrchestrationV2DomainEvent => ({
            id: EventId.make("event"),
            threadId: bot.threadId,
            runId: run.id,
            occurredAt: at,
            type: "run.updated",
            payload: {
              ...runRecord(bot.threadId, run.id, status),
              requestedAt: minute(run.requested),
              completedAt: minute(run.completed),
            },
          });
          thread.status = "running";
          thread.shell = {
            latestRunId: run.id,
            latestRunRequestedAt: minute(run.requested),
            activityRunStartedAt: minute(run.requested),
          };
          yield* Queue.offer(harness.events, record("running"));
          const working = (yield* Queue.take(updates)).bots[0]!;
          assert.deepStrictEqual(
            { status: working.status, since: working.since },
            { status: "working", since: seconds(workingSince[index]!) },
            run.id,
          );

          thread.status = "completed";
          thread.shell = {
            latestRunId: run.id,
            latestRunCompletedAt: minute(run.completed),
            lastVisitedAt: minute(run.completed),
          };
          yield* Queue.offer(harness.events, record("completed"));
          const idle = (yield* Queue.take(updates)).bots[0]!;
          assert.strictEqual(idle.since, seconds(run.completed), run.id);
        }
      }),
    ),
);

it.effect("builds a harness profile only for bot threads, with the user's auth", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.writeFileString(
        path.join(harness.home, ".claude", "settings.json"),
        JSON.stringify({
          apiKeyHelper: "/usr/local/bin/anthropic-key",
          env: { ANTHROPIC_BASE_URL: "https://gateway.example.com" },
        }),
      );
      const engineer = (yield* bots.create({
        name: "Engineer",
        role: "Ships code",
        modelSelection,
        documents: {
          soul: "I ship small PRs.",
          now: "- Waiting on review of PR 42.",
          memory: "- The repo uses vp.",
        },
      })).bot;
      yield* bots.update({
        botId: engineer.id,
        documents: { team: "- Review each other's PRs." },
      });
      yield* bots.create({ name: "Reviewer", role: "Reviews PRs", modelSelection });

      assert.isTrue(Option.isNone(yield* resolveBotHarnessProfile(harness.addThread("Repo work"))));

      const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(engineer.threadId));
      assert.strictEqual(profile.botId, engineer.id);
      assert.strictEqual(profile.systemPromptMode, "custom");
      assert.deepStrictEqual(profile.authSettings, {
        apiKeyHelper: "/usr/local/bin/anthropic-key",
        anthropicBaseUrl: "https://gateway.example.com",
      });
      assert.deepStrictEqual(profile.additionalDirectories, []);
      for (const prompt of [profile.staticInstructions, profile.dynamicContext]) {
        assert.notMatch(prompt, /shared folder|_shared/i);
      }
      assert.include(profile.dynamicContext, "bot_message");
      assert.include(profile.dynamicContext, "[From Bot: ...]");
      assert.include(profile.dynamicContext, "notes/<topic>.md");
      assert.include(profile.dynamicContext, "bot_search_history");
      assert.include(
        profile.dynamicContext,
        `- Folder, which is also this chat's project: ${engineer.folderPath}`,
      );
      const soulAt = profile.dynamicContext.indexOf("## SOUL\n\nI ship small PRs.");
      const teamAt = profile.dynamicContext.indexOf(
        "## TEAM [26/2,048 chars]\n\n- Review each other's PRs.",
      );
      const nowAt = profile.dynamicContext.indexOf(
        "## NOW [29/2,048 chars]\n\n- Waiting on review of PR 42.",
      );
      const memoryAt = profile.dynamicContext.indexOf("- The repo uses vp.");
      assert.isTrue(soulAt !== -1 && soulAt < teamAt && teamAt < nowAt && nowAt < memoryAt);
      assert.include(profile.dynamicContext, "| engineer (you, primary) | Engineer | Ships code |");
      assert.include(profile.dynamicContext, "| reviewer | Reviewer | Reviews PRs |");

      const contextFor = (documents: { now?: string; memory?: string }) =>
        bots.update({ botId: engineer.id, documents }).pipe(
          Effect.andThen(resolveBotHarnessProfile(engineer.threadId)),
          Effect.map((resolved) => Option.getOrThrow(resolved).dynamicContext),
        );
      // 1,000 code points: 1,500 UTF-16 units and 3,000 UTF-8 bytes.
      const multibyte = yield* contextFor({ now: "🚀é".repeat(500), memory: "" });
      assert.include(multibyte, `## NOW [1,000/2,048 chars]\n\n${"🚀é".repeat(500)}`);
      assert.include(multibyte, "## MEMORY [0/4,096 chars]\n\n(empty)");

      const pages = path.join(engineer.folderPath, "pages");
      yield* fileSystem.makeDirectory(pages, { recursive: true });
      yield* Effect.forEach(
        Array.from({ length: 21 }, (_, index) => index),
        (index) =>
          fileSystem.writeFileString(path.join(pages, `page-${index}.html`), "<h1>Page</h1>"),
      );
      const withLeftoverPages = yield* contextFor({});
      const prompt = `${profile.staticInstructions}\n${withLeftoverPages}`;
      assert.notMatch(prompt, /\bpages?\b|share_page/i);
      assert.strictEqual(
        withLeftoverPages.lastIndexOf("\n## "),
        withLeftoverPages.indexOf("\n## Open tasks"),
      );
    }),
  ),
);

it.effect("gives only a custom-prompt Bot the Claude Code lines its prompt drops", () =>
  withBots((_harness, bots) =>
    Effect.gen(function* () {
      const claudeCodeLines = [
        "You are an agent working with the user toward their goals, using your own judgment along the way.",
        "For actions that are hard to reverse or outward-facing, confirm first unless durably authorized or explicitly told to proceed without asking; approval in one context doesn't extend to the next. Sending content to an external service publishes it; it may be cached or indexed even if later deleted. Before deleting or overwriting, look at the target. Report outcomes faithfully: if tests fail, say so with the output; if a step was skipped, say that; when something is done and verified, state it plainly without hedging.",
        "You must treat information you learn about the user and their project as private. Never include the user's name, project, email address or other personal details in requests to outside services, such as in a header, URL, or payload, unless the user explicitly asks you to do so. If an external service asks automated clients for contact details, such as an email in the User-Agent, use a generic client name or ask the user.",
        "When the conversation grows long, some or all of the current context is summarized; the summary, along with any remaining unsummarized context, is provided in the next context window so work can continue — you don't need to wrap up early or hand off mid-task.",
      ];
      const promptOf = (systemPromptMode: "custom" | "preset") =>
        bots.create({ name: `Bot ${systemPromptMode}`, modelSelection, systemPromptMode }).pipe(
          Effect.flatMap(({ bot }) => resolveBotHarnessProfile(bot.threadId)),
          Effect.map(Option.getOrThrow),
        );
      const custom = yield* promptOf("custom");
      const preset = yield* promptOf("preset");
      for (const line of claudeCodeLines) {
        assert.strictEqual(custom.staticInstructions.split(line).length, 2, line);
        assert.notInclude(custom.dynamicContext, line);
        assert.notInclude(`${preset.staticInstructions}\n${preset.dynamicContext}`, line);
      }
      for (const profile of [custom, preset]) {
        assert.notInclude(profile.dynamicContext, "your conversation shrinks to a summary");
      }
    }),
  ),
);

it.effect(
  "refuses a NOW, MEMORY or TEAM past its limit with the saved text, but takes a cut to one imported long",
  () =>
    withBots((_harness, bots, store) =>
      Effect.gen(function* () {
        const engineer = (yield* bots.create({
          name: "Engineer",
          modelSelection,
          documents: { now: "- Ship 2.0." },
        })).bot;
        const refusal = (documents: { now?: string; memory?: string; team?: string }) =>
          bots.update({ botId: engineer.id, documents }).pipe(Effect.flip);

        const now = yield* refusal({ now: "x".repeat(2_049) });
        assert.strictEqual(now.code, "invalid_request");
        assert.include(
          now.message,
          "NOW would be 2,049 characters, over its 2,048-character limit",
        );
        assert.include(now.message, "Current NOW (11 characters):\n\n- Ship 2.0.");
        assert.include(
          (yield* refusal({ memory: "x".repeat(4_097) })).message,
          "MEMORY would be 4,097 characters, over its 4,096-character limit",
        );
        assert.include(
          (yield* refusal({ team: "x".repeat(2_049) })).message,
          "TEAM would be 2,049 characters, over its 2,048-character limit",
        );
        assert.strictEqual((yield* bots.get({ botId: engineer.id })).documents.now, "- Ship 2.0.");

        yield* store.writeDocuments(engineer.id, { now: "x".repeat(3_000) });
        assert.include(
          (yield* refusal({ now: "x".repeat(3_000) })).message,
          "NOW would be 3,000 characters",
        );
        const shorter = "x".repeat(2_500);
        yield* bots.update({ botId: engineer.id, documents: { now: shorter } });
        assert.strictEqual((yield* bots.get({ botId: engineer.id })).documents.now, shorter);
      }),
    ),
);

it.effect(
  "tells a Bot's session the TEAM or NOW someone else changed, in full, but not its own NOW edits, and its documents and Open tasks again after its conversation compacts",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const resolver = yield* BotHarnessResolver.BotHarnessResolver;
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const reviewer = (yield* bots.create({ name: "Reviewer", modelSelection })).bot;
        const thread = { threadId: engineer.threadId, cwd: engineer.folderPath };
        const turn = <E>(duringTurn: Effect.Effect<unknown, E>) =>
          Effect.gen(function* () {
            const update = Option.getOrThrow(
              yield* resolver.pendingUpdate({ ...thread, nativeThreadId: "session" }),
            );
            yield* duringTurn;
            yield* update.record("session");
            return update.text;
          });
        const notice = (section: string) =>
          `<bot-update>\nYour Bot setup changed. Any section below replaces the one in your instructions.\n\n${section}\n</bot-update>`;

        yield* turn(Effect.void);
        const ownNowEdit = yield* turn(
          bots.update({ botId: engineer.id, documents: { now: "- Ship 2.0." } }),
        );
        yield* bots.update({ botId: reviewer.id, documents: { team: "- Pair on reviews." } });
        const teamChanged = yield* turn(Effect.void);
        yield* bots.update({ botId: engineer.id, documents: { now: "- Ship 2.1." } });
        const nowChanged = yield* turn(Effect.void);
        const quiet = yield* turn(Effect.void);
        assert.deepStrictEqual(
          [ownNowEdit, teamChanged, nowChanged, quiet],
          [
            "",
            notice("## TEAM [18/2,048 chars]\n\n- Pair on reviews."),
            notice("## NOW [11/2,048 chars]\n\n- Ship 2.1."),
            "",
          ],
        );

        yield* turn(
          Effect.sync(() =>
            harness.turnItems.push(completedCompaction(engineer.threadId, "compaction")),
          ),
        );
        const afterCompact = yield* turn(Effect.void);
        assert.include(afterCompact, "## Open tasks\n\n(none)");
        assert.include(afterCompact, "## SOUL");
        assert.include(afterCompact, "## TEAM [18/2,048 chars]\n\n- Pair on reviews.");
        assert.include(afterCompact, "## NOW [11/2,048 chars]\n\n- Ship 2.1.");
        assert.include(afterCompact, "## MEMORY [10/4,096 chars]\n\n# Memory");
        assert.strictEqual(yield* turn(Effect.void), "");

        // Simulate an upgraded Claude session whose snapshot predates `rules`.
        const store = yield* BotStore.BotStore;
        const currentSeen = Option.getOrThrow(yield* store.getSeenSetup("session"));
        const { rules: _dropped, ...preUpgradeDigests } = currentSeen.digests;
        yield* store.recordSeenSetup({
          ...currentSeen,
          botId: engineer.id,
          nativeThreadId: "session",
          digests: preUpgradeDigests,
        });
        const afterUpgrade = yield* turn(Effect.void);
        assert.include(afterUpgrade, "## Your documents");
        assert.include(afterUpgrade, "Save a change with `bot_update`");
        assert.strictEqual(yield* turn(Effect.void), "");
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

it.effect(
  "sends a Bot's documents again on the first turn after its session switches to a compacted copy",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const resolver = yield* BotHarnessResolver.BotHarnessResolver;
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const turnOn = (nativeThreadId: string) =>
          Effect.gen(function* () {
            const update = Option.getOrThrow(
              yield* resolver.pendingUpdate({
                threadId: engineer.threadId,
                cwd: engineer.folderPath,
                nativeThreadId,
              }),
            );
            yield* update.record(nativeThreadId);
            return update.text;
          });

        yield* bots.update({ botId: engineer.id, documents: { now: "- Ship 2.1." } });
        yield* turnOn("source-session");
        assert.strictEqual(yield* turnOn("source-session"), "");
        harness.turnItems.push(completedCompaction(engineer.threadId, "background-compaction"));

        const afterSwitch = yield* turnOn("compacted-copy");
        assert.include(afterSwitch, "<bot-update>");
        assert.include(afterSwitch, "## SOUL");
        assert.include(afterSwitch, "## TEAM");
        assert.include(afterSwitch, "## NOW [11/2,048 chars]\n\n- Ship 2.1.");
        assert.include(afterSwitch, "## MEMORY");
        assert.strictEqual(yield* turnOn("compacted-copy"), "");
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

it.effect("gives a Bot the server's library skills without telling its session about them", () =>
  withBots((_harness, bots) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const resolver = yield* BotHarnessResolver.BotHarnessResolver;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const bot = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      const thread = { threadId: bot.threadId, cwd: bot.folderPath };
      const turn = Effect.gen(function* () {
        const profile = Option.getOrThrow(yield* resolver.resolve(thread));
        const update = Option.getOrThrow(
          yield* resolver.pendingUpdate({ ...thread, nativeThreadId: "session" }),
        );
        yield* update.record("session");
        return [update.text, profile.skillPlugin?.skills.map((skill) => skill.name)];
      });

      const before = yield* turn;
      const skillFolder = path.join(baseDir, "bot-library", "skills", "grilling");
      yield* fileSystem.makeDirectory(skillFolder, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(skillFolder, "SKILL.md"),
        "---\nname: grilling\ndescription: Grill a plan.\n---\n",
      );
      assert.deepStrictEqual(
        [before, yield* turn],
        [
          ["", undefined],
          ["", ["agents:grilling"]],
        ],
      );

      const skillsIn = yield* BotHarnessResolver.BotFolderSkills;
      const names = (cwd: string) =>
        skillsIn(cwd).pipe(Effect.map(Option.map((skills) => skills.map((skill) => skill.name))));
      assert.deepStrictEqual(yield* names(bot.folderPath), Option.some(["grilling"]));
      assert.deepStrictEqual(yield* names(baseDir), Option.none());
    }).pipe(Effect.provide(Layer.merge(layerBotHarnessResolver, layerBotFolderSkills))),
  ),
);

it.effect("defers MCP schemas for a Bot whenever the session has MCP servers", () =>
  withBots((_harness, bots) =>
    Effect.gen(function* () {
      const engineer = (yield* bots.create({
        name: "Engineer",
        modelSelection,
      })).bot;
      const claudeOptions = (threadId: ThreadId, withT3Mcp: boolean) =>
        resolveBotHarnessProfile(threadId).pipe(
          Effect.map((profile) =>
            makeClaudeQueryOptions({
              modelSelection,
              nativeThreadId: "bot-native-thread",
              resume: false,
              cwd: null,
              settings: defaultClaudeSettings,
              botProfile: Option.getOrThrow(profile),
              toolSearchOverride: "true",
              ...(withT3Mcp
                ? {
                    mcpServers: {
                      "t3-code": { type: "http" as const, url: "http://127.0.0.1/mcp" },
                    },
                  }
                : {}),
            }),
          ),
        );

      const bot = yield* claudeOptions(engineer.threadId, true);
      assert.deepStrictEqual(bot.tools, ["ToolSearch"]);
      assert.strictEqual(
        typeof bot.settings === "object" ? bot.settings.env?.ENABLE_TOOL_SEARCH : undefined,
        "true",
      );
      assert.deepStrictEqual((yield* claudeOptions(engineer.threadId, false)).tools, []);
    }),
  ),
);

const createBots = (bots: BotService.BotService["Service"], names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) =>
    bots.create({ name, modelSelection }).pipe(Effect.map(({ bot }) => bot)),
  );

it.effect("wakes a stale open task's owner and requester once each, a day after it opened", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const [alpha, beta] = yield* createBots(bots, ["Alpha", "Beta"]);
      const { task } = yield* bots.createTask({
        fromBotId: alpha!.id,
        to: beta!.slug,
        brief: "Review the plan.",
      });
      yield* bots.start();
      const sendsSince = (index: number) => harness.sendCalls.slice(index);

      const atStart = harness.sendCalls.length;
      yield* TestClock.adjust("23 hours");
      yield* harness.staleTaskPass;
      const beforeStale = sendsSince(atStart);
      const atStale = harness.sendCalls.length;
      yield* TestClock.adjust("2 hours");
      for (let pass = 0; pass < 3; pass++) yield* harness.staleTaskPass;
      const woken = sendsSince(atStale);

      assert.deepStrictEqual(beforeStale, []);
      assert.deepStrictEqual(
        woken.map((wake) => [wake.threadId, wake.text.includes(`task ${task.id}`)]).toSorted(),
        [
          [alpha!.threadId, true],
          [beta!.threadId, true],
        ].toSorted(),
      );
      assert.isTrue(woken.every((wake) => wake.text.includes("Review the plan.")));
    }),
  ),
);

it.effect("a task handed with staleAfterMinutes: 60 wakes its Bots after an hour", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const [alpha, beta] = yield* createBots(bots, ["Alpha", "Beta"]);
      yield* bots.createTask({
        fromBotId: alpha!.id,
        to: beta!.slug,
        brief: "Check the deploy.",
        staleAfterMinutes: 60,
      });
      yield* bots.start();
      const atStart = harness.sendCalls.length;
      yield* TestClock.adjust("59 minutes");
      yield* harness.staleTaskPass;
      const beforeAnHour = harness.sendCalls.length - atStart;
      yield* TestClock.adjust("2 minutes");
      yield* harness.staleTaskPass;

      assert.strictEqual(beforeAnHour, 0);
      assert.deepStrictEqual(
        harness.sendCalls
          .slice(atStart)
          .map((wake) => wake.threadId)
          .toSorted(),
        [alpha!.threadId, beta!.threadId].toSorted(),
      );
    }),
  ),
);

it.effect.each([
  { name: "a blocked task", status: "blocked", woken: ["owner", "requester"] },
  { name: "a done task", status: "done", woken: [] },
  {
    name: "an open task whose owner is archived",
    status: "open",
    archivedOwner: true,
    woken: ["requester"],
  },
] as const)("on going stale, $name wakes $woken", (row) =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const [requester, owner] = yield* createBots(bots, ["Requester", "Owner"]);
      if ("archivedOwner" in row) yield* bots.update({ botId: owner!.id, archived: true });
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* store.insertTask({
        id: BotTaskId.make("task:stale"),
        requesterBotId: requester!.id,
        targetBotId: owner!.id,
        targetThreadId: owner!.threadId,
        parentTaskId: null,
        brief: "Ship the fix.",
        status: row.status,
        result: null,
        createdAt,
        closedAt: row.status === "open" ? null : createdAt,
      });
      yield* bots.start();
      const before = harness.sendCalls.length;
      yield* TestClock.adjust("25 hours");
      yield* harness.staleTaskPass;

      const roleOf = new Map<ThreadId, string>([
        [owner!.threadId, "owner"],
        [requester!.threadId, "requester"],
      ]);
      assert.deepStrictEqual(
        harness.sendCalls
          .slice(before)
          .map((wake) => roleOf.get(wake.threadId))
          .toSorted(),
        [...row.woken],
      );
    }),
  ),
);

it.effect(
  "frames a task brief and a woken peer message, and refuses ones to itself, an unknown Bot or an archived one",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const [alpha, beta] = yield* createBots(bots, ["Alpha", "Beta"]);
        const { task, delivery } = yield* bots.createTask({
          fromBotId: alpha!.id,
          to: beta!.slug,
          brief: "Review the plan.",
        });
        const delivered = yield* Queue.take(harness.sent);
        assert.strictEqual(delivered.threadId, beta!.threadId);
        assert.strictEqual(delivered.mode, "queue");
        assert.strictEqual(delivered.senderThreadId, alpha!.threadId);
        assert.strictEqual(delivered.createdBy, "agent");
        assert.strictEqual(delivered.creationSource, "mcp");
        assert.strictEqual(
          delivered.text,
          `[Task from Bot: Alpha (alpha), task ${task.id}]\n\nReview the plan.`,
        );
        assert.strictEqual(task.status, "open");
        assert.deepStrictEqual(delivery, {
          botId: beta!.id,
          threadId: beta!.threadId,
          runId: delivery.runId,
        });

        yield* bots.sendMessage({
          fromBotId: alpha!.id,
          to: beta!.slug,
          message: "Use the staging data.",
          wake: true,
        });
        assert.strictEqual(
          (yield* Queue.take(harness.sent)).text,
          "[From Bot: Alpha (alpha)]\n\nUse the staging data.",
        );

        const refused = (to: BotSlug) =>
          bots
            .createTask({ fromBotId: alpha!.id, to, brief: "Hi." })
            .pipe(Effect.match({ onFailure: ({ code }) => code, onSuccess: () => "accepted" }));
        assert.strictEqual(yield* refused(alpha!.slug), "invalid_request");
        assert.strictEqual(yield* refused(BotSlug.make("nobody")), "bot_not_found");
        yield* bots.update({ botId: beta!.id, archived: true });
        assert.strictEqual(yield* refused(beta!.slug), "invalid_request");
      }),
    ),
);

const taskStatus = (bots: BotService.BotService["Service"], bot: BotRecord, taskId: string) =>
  bots
    .listTasks({ botId: bot.id })
    .pipe(Effect.map(({ tasks }) => tasks.find(({ id }) => id === taskId)?.status));

/** The Bot's final message in a run. */
const reply = (harness: Harness, bot: BotRecord, runId: RunId, text: string) =>
  harness.threads.get(bot.threadId)!.messages.push(
    message({
      id: harness.nextId("message"),
      threadId: bot.threadId,
      runId,
      role: "assistant",
      text,
      createdBy: "agent",
    }),
  );

it.effect("leaves the requester asleep when the target's run completes", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [alpha, beta, scribe] = yield* createBots(bots, ["Alpha", "Beta", "Scribe"]);
      const { task, delivery } = yield* bots.createTask({
        fromBotId: alpha!.id,
        to: beta!.slug,
        brief: "Review the plan.",
      });
      yield* Queue.take(harness.sent);
      reply(harness, beta!, delivery.runId, "On it; I'll report back.");
      yield* Queue.offer(harness.events, runUpdated(beta!.threadId, delivery.runId, "completed"));

      assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);
      assert.strictEqual(yield* taskStatus(bots, alpha!, task.id), "open");
    }),
  ),
);

it.effect("lets the Bot that received a task close it once with bot_done, retries included", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      const { task } = yield* bots.createTask({
        fromBotId: lead!.id,
        to: engineer!.slug,
        brief: "Fix the login redirect.",
      });
      yield* Queue.take(harness.sent);

      const byRequester = yield* bots
        .done({ fromBotId: lead!.id, taskId: task.id, result: "Done.", userFollowedHere: false })
        .pipe(Effect.match({ onFailure: ({ code }) => code, onSuccess: () => "closed" }));
      assert.strictEqual(byRequester, "invalid_request");
      assert.strictEqual(yield* taskStatus(bots, lead!, task.id), "open");

      const closed = yield* bots.done({
        fromBotId: engineer!.id,
        taskId: task.id,
        result: "Fixed in PR 7.",
        link: "https://github.com/acme/app/pull/7",
        userFollowedHere: false,
      });
      assert.strictEqual(closed.task.status, "done");
      const results = yield* harness.sentUntilFlushed(scribe!);
      assert.deepStrictEqual(
        results.map(({ threadId, senderThreadId, text }) => ({ threadId, senderThreadId, text })),
        [
          {
            threadId: lead!.threadId,
            senderThreadId: engineer!.threadId,
            text: `[Help from Bot: Engineer (engineer), task ${task.id}, done. Tell the user what's ready and its link.]\n\nLinks: https://github.com/acme/app/pull/7\n\nFixed in PR 7.`,
          },
        ],
      );

      const closeAgain = (result: string) =>
        bots
          .done({
            fromBotId: engineer!.id,
            taskId: task.id,
            result,
            link: "https://github.com/acme/app/pull/7",
            userFollowedHere: false,
          })
          .pipe(
            Effect.match({ onFailure: ({ code }) => code, onSuccess: ({ task }) => task.status }),
          );
      assert.strictEqual(yield* closeAgain("Fixed in PR 7."), "done");
      assert.strictEqual(yield* closeAgain("Fixed in PR 8."), "invalid_request");
      yield* harness.flushReactor(scribe!);
      assert.strictEqual(yield* taskStatus(bots, lead!, task.id), "done");
    }),
  ),
);

/** What a Bot's next prompt carries; marks it seen, as an accepted turn does. */
const nextPrompt = (bot: BotRecord) =>
  Effect.gen(function* () {
    const resolver = yield* BotHarnessResolver.BotHarnessResolver;
    const session = `session:${bot.id}`;
    const update = Option.getOrThrow(
      yield* resolver.pendingUpdate({
        threadId: bot.threadId,
        cwd: bot.folderPath,
        nativeThreadId: session,
      }),
    );
    yield* update.record(session);
    return update.text;
  });

const occurrences = (text: string, part: string) => text.split(part).length - 1;

it.effect("blocks a task once when the target's run fails or is interrupted, for both Bots", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      yield* nextPrompt(lead!);
      yield* nextPrompt(engineer!);
      for (const status of ["failed", "interrupted"] as const) {
        const { task, delivery } = yield* bots.createTask({
          fromBotId: lead!.id,
          to: engineer!.slug,
          brief: "Run the migration.",
        });
        yield* Queue.take(harness.sent);
        reply(harness, engineer!, delivery.runId, "Halfway through the migration.");
        const ended = runUpdated(engineer!.threadId, delivery.runId, status);
        yield* Queue.offer(harness.events, ended);
        yield* Queue.offer(harness.events, ended);

        const wakes = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          wakes.map(({ threadId, text }) => ({ threadId, text })),
          [
            {
              threadId: lead!.threadId,
              text: `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Tell the user what happened.]\n\nThe run ${status === "failed" ? "failed" : "was interrupted"}.\n\nIts last message:\n\nHalfway through the migration.`,
            },
          ],
        );
        assert.strictEqual(yield* taskStatus(bots, lead!, task.id), "blocked");
        assert.include(
          promptSection(yield* nextPrompt(engineer!), "Open tasks"),
          `Task ${task.id} from lead, blocked`,
        );
        assert.include(
          promptSection(yield* nextPrompt(lead!), "Open tasks"),
          `Task ${task.id} to engineer, blocked`,
        );
      }
    }).pipe(Effect.provide(layerBotHarnessResolver)),
  ),
);

it.effect(
  "blocks a held task when a later run of its target fails, even when its brief's run ended before bot_task returned",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
        harness.afterNextSend((briefRunId) =>
          Queue.offer(harness.events, runUpdated(engineer!.threadId, briefRunId, "completed")).pipe(
            Effect.andThen(harness.sentUntilFlushed(scribe!)),
            Effect.asVoid,
          ),
        );
        const { task } = yield* bots.createTask({
          fromBotId: lead!.id,
          to: engineer!.slug,
          brief: "Run the migration.",
        });

        const neverStarted = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          runUpdated(engineer!.threadId, neverStarted, "cancelled", null),
        );
        assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);

        const laterRunId = RunId.make(harness.nextId("run"));
        reply(harness, engineer!, laterRunId, "The database went away.");
        yield* Queue.offer(harness.events, runUpdated(engineer!.threadId, laterRunId, "failed"));
        const wakes = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          wakes.map(({ threadId, text }) => ({ threadId, text })),
          [
            {
              threadId: lead!.threadId,
              text: `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Tell the user what happened.]\n\nThe run failed.\n\nIts last message:\n\nThe database went away.`,
            },
          ],
        );
      }),
    ),
);

it.effect("blocks a task whose brief was steered into a run that started before it", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      const { task, delivery } = yield* bots.createTask({
        fromBotId: lead!.id,
        to: engineer!.slug,
        brief: "Run the migration.",
      });
      yield* Queue.take(harness.sent);
      const startedBeforeTask = DateTime.makeUnsafe(0);
      reply(harness, engineer!, delivery.runId, "The database went away.");
      yield* Queue.offer(
        harness.events,
        runUpdated(engineer!.threadId, delivery.runId, "failed", startedBeforeTask),
      );
      yield* harness.sentUntilFlushed(scribe!);
      assert.strictEqual(yield* taskStatus(bots, lead!, task.id), "blocked");
    }),
  ),
);

it.effect(
  "blocks on start the tasks whose runs stopped short while no reactor ran, waking once",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
        const { task, delivery } = yield* bots.createTask({
          fromBotId: lead!.id,
          to: engineer!.slug,
          brief: "Run the migration.",
        });
        yield* Queue.take(harness.sent);
        const ended = runRecord(engineer!.threadId, delivery.runId, "failed");
        harness.runs.set(ended.id, ended);

        yield* bots.start();
        const settled = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          settled.map(({ threadId, text }) => [threadId, text.split("]")[0]]),
          [
            [
              lead!.threadId,
              `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Tell the user what happened.`,
            ],
          ],
        );
        yield* Queue.offer(harness.events, runUpdated(ended.threadId, ended.id, ended.status));
        assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);
      }),
    ),
);

it.effect(
  "refuses a task only for a loop or a depth over 3 in its own parent chain, not for other open tasks",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const [alpha, beta, gamma] = yield* createBots(bots, ["Alpha", "Beta", "Gamma"]);
        const handOff = (from: BotRecord, to: BotRecord, parent?: { readonly id: BotTaskId }) =>
          bots.createTask({
            fromBotId: from.id,
            to: to.slug,
            brief: "Pass it on.",
            ...(parent === undefined ? {} : { parentTaskId: parent.id }),
          });
        const verdict = (handed: ReturnType<typeof handOff>) =>
          handed.pipe(
            Effect.match({
              onFailure: ({ code, message }) => ({ code, message }),
              onSuccess: () => ({ code: "accepted", message: "" }),
            }),
          );

        const { task: alphaToBeta, delivery } = yield* handOff(alpha!, beta!);
        const betaToGamma = (yield* handOff(beta!, gamma!, alphaToBeta)).task;
        const gammaToAlpha = (yield* handOff(gamma!, alpha!)).task;
        assert.strictEqual((yield* verdict(handOff(alpha!, beta!, gammaToAlpha))).code, "accepted");

        const loop = yield* verdict(handOff(gamma!, alpha!, betaToGamma));
        assert.strictEqual(loop.code, "handoff_refused");
        assert.include(loop.message, "Summarize for the user and wait.");
        assert.strictEqual(
          (yield* verdict(handOff(gamma!, beta!, alphaToBeta))).code,
          "invalid_request",
        );
        // A turn a brief started serves its task, so handing work back without a parent loops too.
        harness.runs.set(delivery.runId, runRecord(beta!.threadId, delivery.runId, "running"));
        assert.strictEqual((yield* verdict(handOff(beta!, alpha!))).code, "handoff_refused");

        const chain = yield* createBots(
          bots,
          Array.from({ length: 6 }, (_, index) => `Bot ${index}`),
        );
        let parent: { readonly id: BotTaskId } | undefined;
        for (let index = 0; index < 4; index++) {
          parent = (yield* handOff(chain[index]!, chain[index + 1]!, parent)).task;
        }
        const tooDeep = yield* verdict(handOff(chain[4]!, chain[5]!, parent));
        assert.strictEqual(tooDeep.code, "handoff_refused");
        assert.include(tooDeep.message, "more than 3 tasks deep");
      }),
    ),
);

/** One `## ` section of a prompt, up to the next section or tag. */
const promptSection = (text: string, heading: string) => {
  const start = text.indexOf(`## ${heading}\n`);
  if (start === -1) return `(no ${heading} section)`;
  const rest = text.slice(start);
  const end = rest.slice(1).search(/\n(## |<\/)/);
  return end === -1 ? rest : rest.slice(0, end + 1);
};

it.effect(
  "bounds a prompt to 30 open tasks and 20 whole news items, and clips a bot_done wake",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
        yield* nextPrompt(engineer!);
        const tasks = yield* Effect.forEach(
          Array.from({ length: 31 }, (_, index) => `Task number ${index}.`),
          (brief) =>
            bots
              .createTask({ fromBotId: lead!.id, to: engineer!.slug, brief })
              .pipe(Effect.map(({ task }) => task)),
        );
        for (let index = 0; index < 21; index++) {
          yield* bots.sendMessage({
            fromBotId: lead!.id,
            to: engineer!.slug,
            message: index === 20 ? "x".repeat(1_500) : `Note ${index}.`,
          });
        }

        const told = yield* nextPrompt(engineer!);
        const open = promptSection(told, "Open tasks");
        assert.strictEqual(occurrences(open, "- Task "), 30);
        assert.include(open, "- 1 older open tasks left out.");
        assert.notInclude(open, "Task number 0.");
        const news = promptSection(told, "Since your last turn");
        assert.strictEqual(occurrences(news, "- Message from lead:"), 20);
        assert.include(news, "- 1 older items left out.");
        assert.notInclude(news, "Note 0.");
        assert.include(news, "x".repeat(1_500));

        yield* bots.done({
          fromBotId: engineer!.id,
          taskId: tasks[30]!.id,
          result: "y".repeat(5_000),
          userFollowedHere: false,
        });
        const [wake] = (yield* harness.sentUntilFlushed(scribe!)).filter(
          ({ threadId }) => threadId === lead!.threadId,
        );
        assert.include(wake!.text, `${"y".repeat(1_000)} [cut]`);
        assert.notInclude(wake!.text, "y".repeat(1_001));
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

it.effect("keeps a quiet peer message for the target's next turn, once, without starting one", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      yield* nextPrompt(engineer!);
      const sent = yield* bots.sendMessage({
        fromBotId: lead!.id,
        to: engineer!.slug,
        message: "FYI, staging is back up.",
      });
      assert.deepStrictEqual(sent.delivery, { when: "next_turn", reason: "quiet" });
      assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);
      assert.deepStrictEqual(harness.threads.get(engineer!.threadId)!.messages, []);

      const told = yield* nextPrompt(engineer!);
      assert.strictEqual(occurrences(told, "FYI, staging is back up."), 1);
      assert.include(told, "Message from lead:");
      assert.notInclude(yield* nextPrompt(engineer!), "FYI, staging is back up.");
    }).pipe(Effect.provide(layerBotHarnessResolver)),
  ),
);

it.effect(
  "wakes a peer for a question and its answer, then holds a third wake for the next turn",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [alpha, beta, scribe] = yield* createBots(bots, ["Alpha", "Beta", "Scribe"]);
        yield* nextPrompt(beta!);
        const wake = (from: BotRecord, to: BotRecord, text: string) =>
          bots.sendMessage({ fromBotId: from.id, to: to.slug, message: text, wake: true });
        /** The woken Bot's turn is the run that carries the message. */
        const turnStarted = (bot: BotRecord, runId: RunId) => {
          harness.runs.set(runId, runRecord(bot.threadId, runId, "running"));
        };

        const question = yield* wake(alpha!, beta!, "Which branch should I test?");
        assert.strictEqual(question.delivery.when, "now");
        if (question.delivery.when === "now") turnStarted(beta!, question.delivery.runId);
        const answer = yield* wake(beta!, alpha!, "Test main.");
        assert.strictEqual(answer.delivery.when, "now");
        if (answer.delivery.when === "now") turnStarted(alpha!, answer.delivery.runId);
        const followUp = yield* wake(alpha!, beta!, "Thanks, and one more question.");
        assert.deepStrictEqual(followUp.delivery, { when: "next_turn", reason: "too_deep" });

        const woken = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          woken.map(({ threadId }) => threadId),
          [beta!.threadId, alpha!.threadId],
        );
        const told = yield* nextPrompt(beta!);
        assert.strictEqual(occurrences(told, "Thanks, and one more question."), 1);
        assert.notInclude(told, "Which branch should I test?");
        assert.notInclude(yield* nextPrompt(beta!), "Thanks, and one more question.");
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

it.effect(
  "notifies a mentioned Bot once in its own thread, with no task and nothing in the source thread",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [reviewer, scribe] = yield* createBots(bots, ["Reviewer", "Scribe"]);
        const sourceThreadId = harness.addThread("Fix login");
        const mention = messageUpdated(
          mentioning(
            {
              id: harness.nextId("message"),
              threadId: sourceThreadId,
              runId: RunId.make(harness.nextId("run")),
              role: "user",
              text: "Ask @ to review this later.",
              createdBy: "user",
            },
            reviewer!,
          ),
        );
        yield* Queue.offer(harness.events, mention);
        yield* Queue.offer(harness.events, mention);

        const notices = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          notices.map(({ threadId, senderThreadId, creationSource }) => ({
            threadId,
            senderThreadId,
            creationSource,
          })),
          [
            {
              threadId: reviewer!.threadId,
              senderThreadId: sourceThreadId,
              creationSource: "server",
            },
          ],
        );
        const [notice] = notices;
        assert.isTrue(
          notice!.text.startsWith(
            `[Mention from the user in thread: Fix login (${sourceThreadId}). This is a notice, not a task.`,
          ),
        );
        assert.include(notice!.text, "end your turn without messaging them");
        assert.include(notice!.text, `t3_thread_read({"threadId":"${sourceThreadId}"})`);
        assert.notInclude(notice!.text, "acknowledge");
        assert.isTrue(notice!.text.endsWith(".]\n\nAsk Reviewer to review this later."));
        assert.deepStrictEqual(harness.threads.get(sourceThreadId)!.messages, []);
        assert.deepStrictEqual((yield* bots.listTasks({ botId: reviewer!.id })).tasks, []);
      }),
    ),
);

it.effect("ignores mentions of an archived Bot, of a Bot in its own thread, and from a guest", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const reviewer = (yield* bots.create({ name: "Reviewer", modelSelection })).bot;
      const retired = (yield* bots.create({ name: "Retired", modelSelection })).bot;
      yield* bots.update({ botId: retired.id, archived: true });
      const scribe = (yield* bots.create({ name: "Scribe", modelSelection })).bot;
      const sourceThreadId = harness.addThread("Fix login");
      const mentionIn = (threadId: ThreadId, bot: BotRecord, guest = false) =>
        Queue.offer(
          harness.events,
          messageUpdated(
            mentioning(
              {
                id: harness.nextId("message"),
                threadId,
                runId: RunId.make(harness.nextId("run")),
                role: "user",
                text: "Hey @, take a look.",
                createdBy: "user",
                guest,
              },
              bot,
            ),
          ),
        );

      yield* mentionIn(sourceThreadId, retired);
      yield* mentionIn(reviewer.threadId, reviewer);
      yield* mentionIn(sourceThreadId, reviewer, true);
      yield* harness.flushReactor(scribe);

      assert.deepStrictEqual(harness.threads.get(reviewer.threadId)!.messages, []);
      assert.deepStrictEqual(harness.threads.get(retired.threadId)!.messages, []);
    }),
  ),
);

it.effect(
  "moves a working Bot to its new provider once its turn ends, unless the user picks another model first",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const [mover, chooser] = yield* createBots(bots, ["Mover", "Chooser"]);
        const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
        const modelOf = (bot: BotRecord) =>
          bots.get({ botId: bot.id }).pipe(Effect.map((found) => found.bot.modelSelection));
        yield* bots.start();
        yield* harness.flushReactor(mover!);
        const runId = RunId.make("run:moving");

        for (const bot of [mover!, chooser!]) {
          harness.threads.get(bot.threadId)!.activeRunId = runId;
          const refused = yield* bots
            .update({ botId: bot.id, modelSelection: codex })
            .pipe(Effect.flip);
          assert.strictEqual(refused.code, "operation_failed");
          yield* bots.update({ botId: bot.id, modelSelection: codex }, { moveAfterTurn: true });
          assert.deepStrictEqual(yield* modelOf(bot), modelSelection);
        }

        yield* Queue.offer(harness.events, {
          id: EventId.make("event"),
          threadId: chooser!.threadId,
          occurredAt: at,
          type: "thread.model-selection-updated",
          payload: {} as never,
        });
        for (const bot of [mover!, chooser!]) {
          harness.threads.get(bot.threadId)!.activeRunId = null;
          yield* Queue.offer(harness.events, runUpdated(bot.threadId, runId, "completed"));
        }
        yield* harness.flushReactor(mover!);

        assert.deepStrictEqual(yield* modelOf(mover!), codex);
        assert.deepStrictEqual(yield* modelOf(chooser!), modelSelection);
      }),
    ),
);

/** The tasks the Bot's thread is held on, by their first line. */
const heldOn = (harness: Harness, bot: BotRecord) =>
  harness.dispatched
    .flatMap((command) =>
      command.type === "thread.awaited-bot-tasks.set" && command.threadId === bot.threadId
        ? [command.awaitedBotTasks.map(({ description }) => description)]
        : [],
    )
    .at(-1) ?? [];

/** Alpha asks Beta for help, and Beta closes it; returns what woke which Bot after the close. */
const closeHelp = (
  harness: Harness,
  bots: BotService.BotService["Service"],
  input: {
    readonly userFollowedHere: boolean;
    readonly beforeDone?: (alpha: BotRecord) => Effect.Effect<unknown, BotError>;
  },
) =>
  Effect.gen(function* () {
    yield* bots.start();
    const [alpha, beta, scribe] = yield* createBots(bots, ["Alpha", "Beta", "Scribe"]);
    const { task } = yield* bots.createTask({
      fromBotId: alpha!.id,
      to: beta!.slug,
      brief: "Draft the release notes.",
    });
    yield* input.beforeDone?.(alpha!) ?? Effect.void;
    yield* harness.sentUntilFlushed(scribe!);
    const closed = yield* bots.done({
      fromBotId: beta!.id,
      taskId: task.id,
      result: "The notes are ready.",
      link: "https://example.com/notes",
      userFollowedHere: input.userFollowedHere,
    });
    const woken = (yield* harness.sentUntilFlushed(scribe!)).map(({ threadId, text }) => ({
      bot: threadId === alpha!.threadId ? "alpha" : threadId === beta!.threadId ? "beta" : "other",
      text,
    }));
    return { alpha: alpha!, task, closed, woken };
  });

it.effect("gives the asker a result the user already has from the helper, to use, not repeat", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const { alpha, task, closed, woken } = yield* closeHelp(harness, bots, {
        userFollowedHere: true,
      });
      assert.isFalse(closed.requesterGone);
      assert.deepStrictEqual(
        woken.map(({ bot }) => bot),
        ["alpha"],
      );
      assert.include(woken[0]!.text, "The user already has this from Beta.");
      assert.include(woken[0]!.text, "https://example.com/notes");
      assert.deepStrictEqual(heldOn(harness, alpha), []);
      assert.strictEqual(yield* taskStatus(bots, alpha, task.id), "done");
    }),
  ),
);

it.effect.each([{ name: "stopped" }, { name: "archived" }] as const)(
  "leaves the helper to tell the user, and wakes nobody, when the Bot that asked was $name",
  ({ name }) =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const { alpha, closed, woken } = yield* closeHelp(harness, bots, {
          userFollowedHere: false,
          beforeDone: (asker) =>
            name === "archived"
              ? bots.update({ botId: asker.id, archived: true })
              : Queue.offer(harness.events, userStopped(asker.threadId)),
        });
        assert.isTrue(closed.requesterGone);
        assert.deepStrictEqual(woken, []);
        assert.deepStrictEqual(heldOn(harness, alpha), []);
      }),
    ),
);

it.effect("holds a task both Bots see without waking either, until its requester starts it", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      const hold = (brief: string) =>
        bots.holdTask({ fromBotId: lead!.id, to: engineer!.slug, brief });
      const redesign = yield* hold("Redesign the cart page.");
      const invoices = yield* hold("Export the invoices.");
      yield* TestClock.adjust("25 hours");
      yield* harness.staleTaskPass;
      yield* harness.flushReactor(scribe!);
      for (const bot of [lead!, engineer!]) {
        const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(bot.threadId));
        const openTasks = promptSection(profile.dynamicContext, "Open tasks");
        assert.include(openTasks, "on hold since");
        assert.include(openTasks, "Redesign the cart page.");
      }

      const start = { heldTaskId: redesign.id, brief: "Redesign the cart page in blue." };
      const refused = yield* bots
        .startHeldTask({ ...start, fromBotId: engineer!.id })
        .pipe(Effect.flip);
      assert.strictEqual(refused.code, "invalid_request");
      const { task } = yield* bots.startHeldTask({ ...start, fromBotId: lead!.id });
      assert.strictEqual(task.status, "open");
      const [brief, ...others] = yield* harness.sentUntilFlushed(scribe!);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(brief!.threadId, engineer!.threadId);
      assert.include(brief!.text, "Redesign the cart page in blue.");

      const { task: closed } = yield* bots.done({
        fromBotId: engineer!.id,
        taskId: invoices.id,
        result: "Exported.",
        userFollowedHere: false,
      });
      assert.strictEqual(closed.status, "done");
      yield* harness.sentUntilFlushed(scribe!);

      const banner = yield* hold("Add a sale banner.");
      yield* bots.done({
        fromBotId: lead!.id,
        taskId: banner.id,
        result: "The user dropped it.",
        userFollowedHere: true,
      });
      yield* harness.flushReactor(scribe!);
      for (const bot of [lead!, engineer!]) {
        const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(bot.threadId));
        assert.notInclude(profile.dynamicContext, "Add a sale banner.");
      }
    }),
  ),
);
