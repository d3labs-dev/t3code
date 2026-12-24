import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotAvatarReference,
  type BotError,
  type BotId,
  type BotListResult,
  type BotRecord,
  BotSlug,
  BotTaskId,
  type BotTaskStatus,
} from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_USER_REASON,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  botContextRecord,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import {
  CLAUDE_BOT_TOOLS,
  makeClaudeQueryOptions,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as LinkedRunFollower from "../peer/LinkedRunFollower.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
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
  pullRequestUrl: string | null;
  pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  /** Shell fields a test sets beyond the ones above. */
  shell: Partial<OrchestrationV2ThreadShell>;
  shownReplyRunCompletedAt: DateTime.Utc | null;
  /** A real projection store holding the thread's runs and replies, read instead of the field above. */
  replies: ProjectionStore.ProjectionStoreV2["Service"] | null;
  /** Subagents and background jobs that can hold the thread's result. */
  subagents: Array<Pick<OrchestrationV2Subagent, "status" | "completionDelivery">>;
  pendingBackgroundTasks: Array<OrchestrationV2PendingBackgroundTask>;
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

type RequestDetail =
  | Pick<
      Extract<OrchestrationV2TurnItem, { type: "approval_request" }>,
      "type" | "requestKind" | "prompt" | "reason"
    >
  | Pick<Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>, "type" | "questions">;

/** A provider asks in `threadId`: its request goes pending, and the card the user sees. */
const askInThread = (
  threadId: ThreadId,
  runId: RunId,
  requestId: string,
  detail: RequestDetail,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const id = RuntimeRequestId.make(requestId);
  const base = { id: EventId.make("event"), threadId, runId, occurredAt: at };
  return [
    {
      ...base,
      type: "runtime-request.updated",
      payload: {
        id,
        nodeId: NodeId.make(`node:${requestId}`),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: detail.type === "approval_request" ? detail.requestKind : "user_input",
        status: "pending",
        responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
        createdAt: at,
        resolvedAt: null,
      },
    },
    {
      ...base,
      type: "turn-item.updated",
      payload: {
        ...detail,
        id: TurnItemId.make(`item:${requestId}`),
        threadId,
        runId,
        nodeId: NodeId.make(`node:${requestId}`),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        requestId: id,
      },
    },
  ];
};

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
      pullRequestUrl: null,
      pullRequests: [],
      shell: {},
      shownReplyRunCompletedAt: null,
      replies: null,
      subagents: [],
      pendingBackgroundTasks: [],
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
    getThreadTitles: (threadIds) =>
      Effect.sync(() =>
        Object.fromEntries(
          threadIds.flatMap((threadId) => {
            const thread = threads.get(threadId);
            return thread === undefined ? [] : [[threadId, thread.title]];
          }),
        ),
      ),
    getThreadRecords: (threadId, _fields, filter) =>
      Effect.sync(() => {
        const thread = threads.get(threadId)!;
        const { messageIds, messageRunIds, messageRoles, runIds } = filter ?? {};
        return {
          runs:
            runIds === undefined
              ? [...runs.values()].filter((run) => run.threadId === threadId)
              : runIds.map((runId) => runs.get(runId) ?? runRecord(threadId, runId, "running")),
          thread: {
            title: thread.title,
            linkedPullRequest:
              thread.pullRequestUrl === null ? null : { url: thread.pullRequestUrl },
            pullRequests: thread.pullRequests,
          },
          messages: thread.messages.filter(
            (candidate) =>
              (messageIds === undefined || messageIds.includes(candidate.id)) &&
              (messageRunIds === undefined ||
                (candidate.runId !== null && messageRunIds.includes(candidate.runId))) &&
              (messageRoles === undefined || messageRoles.includes(candidate.role)),
          ),
          turnItems: [],
          runtimeRequests: [],
          subagents: thread.subagents,
          providerThreads: [{ pendingBackgroundTasks: thread.pendingBackgroundTasks }],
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
          getLatestShownReplyRunCompletedAt: (threadId) => {
            const thread = threads.get(threadId);
            return thread?.replies != null
              ? thread.replies.getLatestShownReplyRunCompletedAt(threadId)
              : Effect.succeed(thread?.shownReplyRunCompletedAt ?? null);
          },
          getThreadAndProjectTitles: (threadIds) =>
            Effect.sync(() =>
              Object.fromEntries(
                threadIds.flatMap((threadId) => {
                  const thread = threads.get(threadId);
                  if (thread === undefined) return [];
                  const project = bootstraps.find(
                    ({ projectId }) => projectId === thread.projectId,
                  );
                  return [
                    [threadId, { title: thread.title, projectTitle: project?.title ?? null }],
                  ];
                }),
              ),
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
   * Events are handled in order, so once this sentinel's wake arrives every earlier event is done.
   * Returns what reached Bots before it.
   */
  const sentUntilFlushed = (bot: BotRecord) =>
    Effect.gen(function* () {
      const codingThreadId = addThread("Sentinel");
      const runId = RunId.make(nextId("run"));
      yield* Queue.offer(
        events,
        messageUpdated(
          message({
            id: nextId("message"),
            threadId: codingThreadId,
            runId,
            role: "user",
            text: "Sentinel",
            createdBy: "agent",
            senderThreadId: bot.threadId,
          }),
        ),
      );
      yield* Queue.offer(events, runUpdated(codingThreadId, runId, "completed"));
      const earlier: Array<ThreadManagement.ThreadManagementSendInput> = [];
      for (;;) {
        const wake = yield* Queue.take(sent);
        if (wake.threadId === bot.threadId && wake.text.includes(`(${codingThreadId})`)) {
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
        codingThreads: [],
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

it.effect("rewrites each Bot's AGENTS.md on start, without recreating a deleted folder", () =>
  withBots((_harness, bots) =>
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
      yield* bots.start();
      assert.strictEqual(yield* fileSystem.readFileString(agentsPath), current);
      assert.isFalse(yield* fileSystem.exists(gone.folderPath));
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
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly status: FakeThread["status"];
          readonly shell: Partial<OrchestrationV2ThreadShell>;
          readonly shownReplyRunCompletedAt?: DateTime.Utc;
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
            shownReplyRunCompletedAt: minute(10),
            expected: { status: "idle", since: seconds(10), unread: true },
          },
          {
            name: "reply read",
            status: "completed",
            shell: { ...replied, lastVisitedAt: minute(12) },
            shownReplyRunCompletedAt: minute(10),
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "thread never visited",
            status: "completed",
            shell: { ...replied, lastVisitedAt: null },
            shownReplyRunCompletedAt: minute(10),
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "ended with NO_REPLY after the last reply was read",
            status: "completed",
            shell: replied,
            shownReplyRunCompletedAt: minute(3),
            expected: { status: "idle", since: seconds(10), unread: false },
          },
          {
            name: "marked unread after a NO_REPLY run",
            status: "completed",
            shell: {
              ...replied,
              lastVisitedAt: DateTime.subtract(minute(10), { milliseconds: 1 }),
            },
            shownReplyRunCompletedAt: minute(3),
            expected: { status: "idle", since: seconds(10), unread: true },
          },
          {
            name: "waiting on a card the user can leave for later",
            status: "completed",
            shell: { ...replied, pendingRequests: [card(4)] },
            shownReplyRunCompletedAt: minute(3),
            expected: { status: "waiting", since: seconds(4), unread: false },
          },
          {
            name: "interrupted after a reply",
            status: "interrupted",
            shell: replied,
            shownReplyRunCompletedAt: minute(10),
            expected: { status: "idle", since: seconds(10), unread: true },
          },
        ];
        for (const { name, status, shell, shownReplyRunCompletedAt = null, expected } of cases) {
          thread.status = status;
          thread.shell = shell;
          thread.shownReplyRunCompletedAt = shownReplyRunCompletedAt;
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
        thread.shownReplyRunCompletedAt = minute(10);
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

it.effect("shows a Bot unread only for a reply its chat still shows", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const bot = (yield* bots.create({ name: "Dockson", modelSelection })).bot;
      const thread = harness.threads.get(bot.threadId)!;
      const replies = Context.get(
        yield* Layer.build(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(SqlitePersistence.layerMemory),
          ),
        ),
        ProjectionStore.ProjectionStoreV2,
      );
      const minute = (minutes: number) => DateTime.add(at, { minutes });
      const reply = (
        ordinal: number,
        status: "completed" | "rolled_back",
        text: string,
        promptId = `message:${ordinal}:prompt`,
      ) => {
        const runId = RunId.make(`run:${ordinal}`);
        const base = { threadId: bot.threadId, occurredAt: minute(ordinal * 10) };
        return Effect.forEach(
          [
            {
              ...base,
              id: EventId.make(`event:${ordinal}:prompt`),
              type: "message.updated",
              payload: {
                id: MessageId.make(promptId),
                threadId: bot.threadId,
                runId,
                nodeId: null,
                attachments: [],
                streaming: false,
                role: "user",
                text: "[Task from Bot: Navani (navani), task task-9]\n\nDesign the lobby.",
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: base.occurredAt,
                updatedAt: base.occurredAt,
              },
            },
            {
              ...base,
              id: EventId.make(`event:${ordinal}:run`),
              type: "run.created",
              runId,
              nodeId: NodeId.make(`node:${ordinal}`),
              driver: ProviderDriverKind.make("claudeAgent"),
              payload: {
                id: runId,
                threadId: bot.threadId,
                ordinal,
                status,
                modelSelection,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                userMessageId: MessageId.make(promptId),
                rootNodeId: null,
                activeAttemptId: null,
                checkpointId: null,
                contextHandoffId: null,
                requestedAt: base.occurredAt,
                startedAt: base.occurredAt,
                completedAt: minute(ordinal * 10 + 5),
              },
            },
            {
              ...base,
              id: EventId.make(`event:${ordinal}:reply`),
              type: "message.updated",
              payload: {
                id: MessageId.make(`message:${ordinal}:reply`),
                threadId: bot.threadId,
                runId,
                nodeId: null,
                attachments: [],
                streaming: false,
                role: "assistant",
                text,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: base.occurredAt,
                updatedAt: base.occurredAt,
              },
            },
          ] as const satisfies ReadonlyArray<OrchestrationV2DomainEvent>,
          replies.apply,
        );
      };
      const unread = Effect.map(bots.list({}), ({ bots: [entry] }) => entry?.unread === true);
      thread.status = "completed";
      thread.shell = { lastVisitedAt: minute(20) };
      thread.replies = replies;

      yield* reply(1, "completed", "Disk use is up 4 GB since yesterday.");
      yield* reply(2, "completed", "  **NO_REPLY.**  ");
      assert.isFalse(yield* unread, "a NO_REPLY run after the visit");
      yield* reply(3, "rolled_back", "An answer the user undid.");
      assert.isFalse(yield* unread, "a rolled-back reply after the visit");
      yield* reply(4, "completed", "The lobby design is ready.", "bot-help:task-9");
      assert.isFalse(yield* unread, "a reply on a help task after the visit");
      const answer = `The lobby is ready for review. ${"It uses the new palette. ".repeat(6)}`;
      const answered = (ordinal: number, followUp: "user_message" | "command_execution") =>
        Effect.gen(function* () {
          const runId = RunId.make(`run:${ordinal}`);
          const itemAt = minute(ordinal * 10 + 1);
          yield* reply(ordinal, "completed", answer);
          const base = {
            threadId: bot.threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            status: "completed",
            title: null,
            startedAt: itemAt,
            completedAt: itemAt,
            updatedAt: itemAt,
          } as const;
          const message = { threadId: bot.threadId, runId, nodeId: null, attachments: [] };
          const events = [
            {
              type: "turn-item.updated",
              payload: {
                ...base,
                id: TurnItemId.make(`item:${ordinal}:answer`),
                ordinal: 1,
                type: "assistant_message",
                messageId: MessageId.make(`message:${ordinal}:reply`),
                text: answer,
                streaming: false,
              },
            },
            {
              type: "turn-item.updated",
              payload: {
                ...base,
                id: TurnItemId.make(`item:${ordinal}:follow-up`),
                ordinal: 2,
                ...(followUp === "user_message"
                  ? {
                      type: followUp,
                      messageId: MessageId.make(`message:${ordinal}:follow-up`),
                      createdBy: "user",
                      creationSource: "web",
                      inputIntent: "steer",
                      text: "Thanks!",
                      attachments: [],
                    }
                  : { type: followUp, input: "date", output: "" }),
              },
            },
            {
              type: "message.updated",
              payload: {
                ...message,
                id: MessageId.make(`message:${ordinal}:end`),
                role: "assistant",
                text: "NO_REPLY",
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: itemAt,
                updatedAt: itemAt,
              },
            },
          ] as const;
          yield* Effect.forEach(events, (event, index) =>
            replies.apply({
              ...event,
              id: EventId.make(`event:${ordinal}:answered:${index}`),
              threadId: bot.threadId,
              occurredAt: itemAt,
            } as OrchestrationV2DomainEvent),
          );
        });
      yield* answered(5, "command_execution");
      assert.isFalse(yield* unread, "a working note before NO_REPLY after the visit");
      yield* answered(6, "user_message");
      assert.isTrue(yield* unread, "an answer someone followed up on before NO_REPLY");
      thread.shell = { lastVisitedAt: minute(70) };
      yield* reply(7, "completed", "Disk use is back down.");
      assert.isTrue(yield* unread, "a shown reply after the visit");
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
      assert.include(profile.staticInstructions, "bot_message");
      assert.include(profile.staticInstructions, "[From Bot: ...]");
      const codingWorkLines = (
        profile.staticInstructions.split("## Coding work").at(1) ?? ""
      ).split("\n");
      const linesNaming = (tool: string) =>
        codingWorkLines.filter((line) => line.includes(`\`${tool}\``));
      const [threadRoute = "", ...otherThreadRoutes] = linesNaming("t3_thread_launch");
      assert.isEmpty(otherThreadRoutes);
      assert.notInclude(profile.staticInstructions, "delegate_task");
      assert.include(threadRoute, "`environmentId`");
      assert.include(threadRoute, "It wakes you once it's at rest");
      assert.include(
        threadRoute,
        "The user has asked you to launch one whenever your work needs it.",
      );
      assert.lengthOf(linesNaming("t3_thread_organize"), 1);
      assert.notInclude(codingWorkLines.join("\n"), "target.environmentId");
      assert.notInclude(codingWorkLines.join("\n"), "git worktree");
      assert.isTrue(
        codingWorkLines.some(
          (line) => line.includes("complete brief") && line.includes("end your turn"),
        ),
      );
      assert.include(profile.dynamicContext, "notes/<topic>.md");
      assert.include(profile.staticInstructions, "bot_search_history");
      assert.include(profile.dynamicContext, `- Folder: ${engineer.folderPath}`);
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
        withLeftoverPages.indexOf("\n## Reply shape"),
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
        "When you have enough information to act, act. Do not re-derive facts already established in the conversation, re-litigate a decision the user has already made, or narrate options you will not pursue. If you are weighing a choice, give a recommendation, not an exhaustive survey.",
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

        // Simulate an upgraded Claude session whose snapshot predates `documentRules`.
        const store = yield* BotStore.BotStore;
        const currentSeen = Option.getOrThrow(yield* store.getSeenSetup("session"));
        const { documentRules: _dropped, ...preUpgradeDigests } = currentSeen.digests;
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
      assert.deepStrictEqual(bot.tools, [...CLAUDE_BOT_TOOLS, "ToolSearch"]);
      assert.strictEqual(
        typeof bot.settings === "object" ? bot.settings.env?.ENABLE_TOOL_SEARCH : undefined,
        "true",
      );
      assert.deepStrictEqual(
        (yield* claudeOptions(engineer.threadId, false)).tools,
        CLAUDE_BOT_TOOLS,
      );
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
  { name: "an open Bot task", kind: "bot", status: "open", woken: ["owner", "requester"] },
  { name: "a blocked Bot task", kind: "bot", status: "blocked", woken: ["owner", "requester"] },
  { name: "a blocked coding-thread task", kind: "thread", status: "blocked", woken: [] },
  { name: "an open coding-thread task", kind: "thread", status: "open", woken: ["requester"] },
  { name: "a done Bot task", kind: "bot", status: "done", woken: [] },
  {
    name: "an open Bot task whose owner is archived",
    kind: "bot",
    status: "open",
    archivedOwner: true,
    woken: ["requester"],
  },
] as const)("on going stale, $name wakes $woken", (row) =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const [requester, owner] = yield* createBots(bots, ["Requester", "Owner"]);
      if ("archivedOwner" in row) yield* bots.update({ botId: owner!.id, archived: true });
      const codingThreadId = harness.addThread("Fix login");
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const closedAt = row.status === "open" ? null : createdAt;
      const fields = {
        id: BotTaskId.make("task:stale"),
        requesterBotId: requester!.id,
        brief: "Ship the fix.",
        status: row.status,
        result: null,
        createdAt,
        closedAt,
      };
      yield* store.insertTask(
        row.kind === "bot"
          ? {
              ...fields,
              kind: "bot",
              targetBotId: owner!.id,
              targetThreadId: owner!.threadId,
              parentTaskId: null,
            }
          : {
              ...fields,
              kind: "thread",
              targetThreadId: codingThreadId,
              watchedEnvironmentId: null,
              watchedRunId: RunId.make("run:fix-login"),
              parentTaskId: null,
            },
      );
      yield* bots.start();
      const before = harness.sendCalls.length;
      yield* TestClock.adjust("25 hours");
      yield* harness.staleTaskPass;

      const roleOf = new Map<ThreadId, string>([
        [owner!.threadId, "owner"],
        [requester!.threadId, "requester"],
        [codingThreadId, "coding thread"],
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

it.effect(
  "lets an engineer Bot hold a task across a coding thread and close it once with bot_done, retries included",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
        const { task, delivery } = yield* bots.createTask({
          fromBotId: lead!.id,
          to: engineer!.slug,
          brief: "Fix the login redirect.",
        });
        yield* Queue.take(harness.sent);
        harness.runs.set(delivery.runId, runRecord(engineer!.threadId, delivery.runId, "running"));

        const codingThreadId = harness.addThread("Fix login");
        const codingRunId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: codingThreadId,
              runId: codingRunId,
              role: "user",
              text: "Fix the login redirect and open a PR.",
              createdBy: "agent",
              senderThreadId: engineer!.threadId,
            }),
          ),
        );
        yield* harness.flushReactor(scribe!);
        reply(harness, engineer!, delivery.runId, "Started a coding thread.");
        yield* Queue.offer(
          harness.events,
          runUpdated(engineer!.threadId, delivery.runId, "completed"),
        );
        assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);

        yield* Queue.offer(harness.events, runUpdated(codingThreadId, codingRunId, "completed"));
        const codingUpdates = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          codingUpdates.map(({ threadId, text }) => [
            threadId,
            text.startsWith(
              `[Your coding thread is ready: Fix login (${codingThreadId}). It serves help task ${task.id}: close that task with bot_done, with the result and its link, and don't text the user.]`,
            ),
          ]),
          [[engineer!.threadId, true]],
        );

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
              text: `[Help from Bot: Engineer (engineer), task ${task.id}, done. Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://github.com/acme/app/pull/7\n\nFixed in PR 7.`,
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
              text: `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Text the user now in one or two sentences: what happened.]\n\nThe run ${status === "failed" ? "failed" : "was interrupted"}.\n\nIts last message:\n\nHalfway through the migration.`,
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
              text: `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Text the user now in one or two sentences: what happened.]\n\nThe run failed.\n\nIts last message:\n\nThe database went away.`,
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

it.effect("settles on start the tasks whose runs ended while no reactor ran, waking once", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const [lead, engineer, scribe] = yield* createBots(bots, ["Lead", "Engineer", "Scribe"]);
      const { task, delivery } = yield* bots.createTask({
        fromBotId: lead!.id,
        to: engineer!.slug,
        brief: "Run the migration.",
      });
      yield* Queue.take(harness.sent);
      const codingThreadId = harness.addThread("Fix login");
      const codingRunId = RunId.make(harness.nextId("run"));
      yield* store.insertTask({
        kind: "thread",
        id: BotTaskId.make("task:coding"),
        requesterBotId: engineer!.id,
        targetThreadId: codingThreadId,
        watchedEnvironmentId: null,
        brief: "Fix the login redirect.",
        status: "open",
        result: null,
        watchedRunId: codingRunId,
        parentTaskId: null,
        createdAt: task.createdAt,
        closedAt: null,
      });
      const ended = [
        runRecord(engineer!.threadId, delivery.runId, "failed"),
        runRecord(codingThreadId, codingRunId, "completed"),
      ];
      for (const run of ended) harness.runs.set(run.id, run);

      yield* bots.start();
      const settled = yield* harness.sentUntilFlushed(scribe!);
      assert.deepStrictEqual(
        settled.map(({ threadId, text }) => [threadId, text.split("]")[0]]).toSorted(),
        [
          [
            lead!.threadId,
            `[Help from Bot: Engineer (engineer), task ${task.id}, blocked. Text the user now in one or two sentences: what happened.`,
          ],
          [
            engineer!.threadId,
            `[Your coding thread is ready: Fix login (${codingThreadId}). Text the user now in one or two sentences: what's ready and its link.`,
          ],
        ].toSorted(),
      );
      for (const run of ended) {
        yield* Queue.offer(harness.events, runUpdated(run.threadId, run.id, run.status));
      }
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
  "lists a supervised coding thread in the Bot's open tasks until its run ends, then closes it for good",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [engineer, scribe] = yield* createBots(bots, ["Engineer", "Scribe"]);
        yield* nextPrompt(engineer!);
        const launch = (title: string, text: string) => {
          const threadId = harness.addThread(title);
          const runId = RunId.make(harness.nextId("run"));
          const launched = messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId,
              runId,
              role: "user",
              text,
              createdBy: "agent",
              senderThreadId: engineer!.threadId,
            }),
          );
          return Queue.offer(harness.events, launched).pipe(
            Effect.as({ threadId, runId, launched }),
          );
        };
        const fix = yield* launch(
          "Fix login",
          "Fix the login redirect.\n\nThe callback drops the next param.",
        );
        const flaky = yield* launch("Flaky test", "Deflake the login test.");
        const flakyThread = harness.threads.get(flaky.threadId)!;
        harness.threads.set(flaky.threadId, {
          ...flakyThread,
          projectId: ProjectId.make("project:deleted"),
        });
        yield* harness.flushReactor(scribe!);

        const watching = promptSection(yield* nextPrompt(engineer!), "Open tasks");
        assert.include(watching, `on coding thread "Fix login" (Bots, ${fix.threadId}), opened`);
        assert.include(watching, `on coding thread "Flaky test" (${flaky.threadId}), opened`);
        assert.include(watching, "Fix the login redirect.");
        assert.notInclude(watching, "The callback drops the next param.");

        const fixThread = harness.threads.get(fix.threadId)!;
        harness.threads.delete(fix.threadId);
        const unknown = promptSection(yield* nextPrompt(engineer!), "Open tasks");
        harness.threads.set(fix.threadId, fixThread);
        assert.include(unknown, `on coding thread ${fix.threadId}, opened`);

        yield* Queue.offer(harness.events, runUpdated(fix.threadId, fix.runId, "completed"));
        yield* Queue.offer(harness.events, runUpdated(flaky.threadId, flaky.runId, "failed"));
        yield* harness.sentUntilFlushed(scribe!);
        // message.updated repeats for one message, even after its run ended.
        yield* Queue.offer(harness.events, fix.launched);
        yield* harness.flushReactor(scribe!);
        const closed = promptSection(yield* nextPrompt(engineer!), "Open tasks");
        assert.strictEqual(closed, "## Open tasks\n\n(none)");
        const { tasks } = yield* bots.listTasks({ botId: engineer!.id });
        assert.deepStrictEqual(
          tasks.map(({ targetThreadId, status }) => [targetThreadId, status]),
          [
            [flaky.threadId, "blocked"],
            [fix.threadId, "done"],
          ],
        );
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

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
  "wakes the bot that launched a coding thread when that thread finishes or fails, and streams its latest status",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const updates = yield* bots
          .subscribeList({})
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        const nextLinks = (
          until: (links: BotListResult["codingThreads"]) => boolean,
        ): Effect.Effect<ReadonlyArray<readonly [BotId, ThreadId, BotTaskStatus]>> =>
          Queue.take(updates).pipe(
            Effect.orDie,
            Effect.map(({ codingThreads }) => codingThreads),
            Effect.repeat({ until }),
            Effect.map((links) =>
              links.map(({ botId, threadId, status }) => [botId, threadId, status] as const),
            ),
          );
        const messageCodingThread = (threadId: ThreadId) =>
          Effect.gen(function* () {
            const runId = RunId.make(harness.nextId("run"));
            const launched = messageUpdated(
              message({
                id: harness.nextId("message"),
                threadId,
                runId,
                role: "user",
                text: "Fix the login redirect.",
                createdBy: "agent",
                senderThreadId: engineer.threadId,
              }),
            );
            // message.updated repeats for one message; the watch must not.
            yield* Queue.offer(harness.events, launched);
            yield* Queue.offer(harness.events, launched);
            return { threadId, runId };
          });
        const launchCodingThread = (title: string) => messageCodingThread(harness.addThread(title));

        const fix = yield* launchCodingThread("Fix login");
        assert.deepStrictEqual(yield* nextLinks((links) => links.length > 0), [
          [engineer.id, fix.threadId, "open"],
        ]);
        const fixThread = harness.threads.get(fix.threadId)!;
        fixThread.pullRequestUrl = "https://github.com/acme/app/pull/7";
        fixThread.messages.push(
          message({
            id: harness.nextId("message"),
            threadId: fix.threadId,
            runId: fix.runId,
            role: "assistant",
            text: "Fixed the redirect and opened a PR.",
            createdBy: "agent",
          }),
        );
        yield* Queue.offer(harness.events, runUpdated(fix.threadId, fix.runId, "completed"));
        const completed = yield* Queue.take(harness.sent);
        assert.strictEqual(completed.threadId, engineer.threadId);
        assert.strictEqual(completed.mode, "queue");
        assert.strictEqual(
          completed.text,
          `[Your coding thread is ready: Fix login (${fix.threadId}). Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://github.com/acme/app/pull/7\n\nFixed the redirect and opened a PR.`,
        );
        assert.deepStrictEqual(yield* nextLinks((links) => links[0]?.status === "done"), [
          [engineer.id, fix.threadId, "done"],
        ]);

        const flaky = yield* launchCodingThread("Flaky test");
        yield* Queue.offer(harness.events, runUpdated(flaky.threadId, flaky.runId, "failed"));
        const failure = yield* Queue.take(harness.sent);
        assert.strictEqual(failure.threadId, engineer.threadId);
        assert.isTrue(
          failure.text.startsWith(
            `[Your coding thread stopped (failed): Flaky test (${flaky.threadId}). Text the user now in one or two sentences: what happened and its link.]`,
          ),
        );

        // A second round reopens the thread's one task rather than adding another.
        yield* TestClock.adjust("1 second");
        const rerun = yield* messageCodingThread(fix.threadId);
        assert.deepStrictEqual(yield* nextLinks((links) => links[0]?.threadId === fix.threadId), [
          [engineer.id, fix.threadId, "open"],
          [engineer.id, flaky.threadId, "blocked"],
        ]);
        yield* Queue.offer(harness.events, runUpdated(fix.threadId, rerun.runId, "completed"));
        yield* Queue.take(harness.sent);

        const { tasks } = yield* bots.listTasks({ botId: engineer.id });
        assert.deepStrictEqual(
          tasks.map(({ kind, targetThreadId, brief, status }) => [
            kind,
            targetThreadId,
            brief,
            status,
          ]),
          [
            ["thread", fix.threadId, "Fix the login redirect.", "done"],
            ["thread", flaky.threadId, "Fix the login redirect.", "blocked"],
          ],
        );
        assert.deepStrictEqual(
          (yield* bots.list({})).codingThreads.map(({ threadId, status }) => [threadId, status]),
          [
            [fix.threadId, "done"],
            [flaky.threadId, "blocked"],
          ],
        );

        harness.threads.delete(flaky.threadId);
        yield* Queue.offer(harness.events, {
          id: EventId.make("event"),
          threadId: flaky.threadId,
          occurredAt: at,
          type: "thread.deleted",
          payload: {} as never,
        });
        assert.deepStrictEqual(yield* nextLinks((links) => links.length === 1), [
          [engineer.id, fix.threadId, "done"],
        ]);

        yield* bots.update({ botId: engineer.id, archived: true });
        assert.lengthOf((yield* bots.list({})).codingThreads, 0);
        assert.lengthOf((yield* bots.list({ includeArchived: true })).codingThreads, 1);
      }),
    ),
);

it.effect(
  "wakes a Bot on every request its coding thread raises, with what it asks, and nobody on a helper Bot's",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const codingThreadId = harness.addThread("Fix login");
        const runId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: codingThreadId,
              runId,
              role: "user",
              text: "Fix the login redirect.",
              createdBy: "agent",
              senderThreadId: engineer.threadId,
            }),
          ),
        );

        yield* Queue.offerAll(
          harness.events,
          askInThread(codingThreadId, runId, "request:test", {
            type: "approval_request",
            requestKind: "command",
            prompt: "pnpm test",
          }),
        );
        yield* Queue.offerAll(
          harness.events,
          askInThread(codingThreadId, runId, "request:db", {
            type: "user_input_request",
            questions: [
              {
                id: "db",
                header: "Database",
                question: "Which database should the session store use?",
                options: [
                  { label: "Postgres", description: "The app database" },
                  { label: "Redis", description: "A cache" },
                ],
              },
            ],
          }),
        );

        const wakes = yield* harness.sentUntilFlushed(engineer);
        assert.deepStrictEqual(
          wakes.map(({ threadId }) => threadId),
          [engineer.threadId, engineer.threadId],
        );
        assert.include(wakes[0]!.text, "pnpm test");
        assert.include(
          wakes[1]!.text,
          `[Your coding thread is waiting: Fix login (${codingThreadId}).`,
        );
        assert.include(wakes[1]!.text, "Which database should the session store use?");
        assert.include(wakes[1]!.text, "Postgres");
        assert.include(wakes[1]!.text, "Redis");
        assert.include(wakes[1]!.text, "request:db");

        const lead = (yield* bots.create({ name: "Lead", modelSelection })).bot;
        const { delivery } = yield* bots.createTask({
          fromBotId: lead.id,
          to: engineer.slug,
          brief: "Ship the login fix.",
        });
        yield* Queue.take(harness.sent);
        yield* Queue.offer(
          harness.events,
          runUpdated(engineer.threadId, delivery.runId, "completed"),
        );
        const laterRunId = RunId.make(harness.nextId("run"));
        yield* Queue.offerAll(
          harness.events,
          askInThread(engineer.threadId, laterRunId, "request:deploy", {
            type: "approval_request",
            requestKind: "command",
            prompt: "pnpm deploy",
          }),
        );
        yield* harness.flushReactor(engineer);
      }),
    ),
);

const mac = EnvironmentId.make("environment:mac");

/** The follower here, with the other machine played by `there`. */
const linkedRuns = (
  bots: BotService.BotService["Service"],
  store: BotStore.BotStore["Service"],
  there: Partial<PeerForwarding.PeerForwarding["Service"]>,
) =>
  Layer.build(
    LinkedRunFollower.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(PeerForwarding.PeerForwarding)(there),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:omarchy")),
          }),
          Layer.succeed(BotService.BotService, bots),
          Layer.succeed(BotStore.BotStore, store),
        ),
      ),
    ),
  ).pipe(Effect.map((context) => Context.get(context, LinkedRunFollower.LinkedRunFollower)));

/** A `t3_thread_launch` or `t3_thread_send` the Bot's thread made there, answered with `runId`. */
const forwardedBy = (
  follower: LinkedRunFollower.LinkedRunFollower["Service"],
  bot: BotRecord,
  threadId: ThreadId,
  runId: RunId,
) =>
  follower
    .forwarded(mac, { threadId, runId })
    .pipe(
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        RemoteDelegation.followScope(
          EnvironmentId.make("environment:omarchy"),
          { threadId: bot.threadId, providerInstanceId: modelSelection.instanceId },
          "provider-session",
          bot.threadId,
        ),
      ),
    );

/**
 * A run there that ends when `end` is called, having said `items`. Until then each wait runs out
 * as `waiting`, as a long run's or an open question's do, unless `waiting` is null.
 */
const runThere = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly title: string;
  readonly waiting: OrchestratorMcpThreadWaitResult["status"] | null;
  readonly items: ReadonlyArray<object>;
}) =>
  Effect.gen(function* () {
    const ended = yield* Deferred.make<void>();
    const there: Partial<PeerForwarding.PeerForwarding["Service"]> = {
      waitForThread: (_scope, environmentId, wait) =>
        Effect.gen(function* () {
          // A wait without a run asks whether the thread as a whole rests; here, this run is all of it.
          assert.deepStrictEqual(
            [environmentId, wait.threadId, wait.runId ?? input.runId],
            [mac, input.threadId, input.runId],
          );
          const base = { threadId: input.threadId, runId: input.runId };
          if (input.waiting !== null && !(yield* Deferred.isDone(ended))) {
            yield* Effect.yieldNow;
            return { ...base, status: input.waiting, timedOut: true };
          }
          yield* Deferred.await(ended);
          return { ...base, status: "completed", timedOut: false };
        }),
      readThread: () =>
        Effect.succeed({
          thread: { title: input.title, linkedPullRequest: null },
          recentRuns: [],
          items: input.items,
          nextPosition: null,
          hasMore: false,
        } as never),
    };
    return { there, end: Deferred.succeed(ended, undefined) };
  });

it.effect(
  "wakes a Bot once when the run it started in a linked environment ends, and shows it supervising that thread",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const threadId = ThreadId.make("thread:on-mac");
        const runId = RunId.make("run:on-mac");
        const run = yield* runThere({
          threadId,
          runId,
          title: "Fix login on the Mac",
          waiting: "running",
          items: [
            { type: "assistant_message", runId: RunId.make("run:earlier"), text: "Earlier." },
            { type: "assistant_message", runId, text: "Fixed it." },
          ],
        });
        const follower = yield* linkedRuns(bots, store, run.there);
        yield* forwardedBy(follower, engineer, threadId, runId);
        assert.deepStrictEqual(
          (yield* bots.list({})).codingThreads.map(({ botId, environmentId, status }) => [
            botId,
            environmentId,
            status,
          ]),
          [[engineer.id, mac, "open"]],
        );

        yield* run.end;
        const wake = yield* Queue.take(harness.sent);
        assert.strictEqual(wake.threadId, engineer.threadId);
        assert.strictEqual(
          wake.text,
          `[Your coding thread is ready: Fix login on the Mac (${threadId} in environment ${mac}). Text the user now in one or two sentences: what's ready and its link.]\n\nFixed it.`,
        );
        assert.deepStrictEqual(wake.linkedSender, {
          environmentId: mac,
          threadId,
          title: "Fix login on the Mac",
        });
        assert.isUndefined(wake.senderThreadId);
        yield* harness.flushReactor(engineer);
        assert.strictEqual((yield* bots.list({})).codingThreads[0]?.status, "done");
      }),
    ),
);

const questionCard = (runId: RunId) => ({
  type: "user_input_request",
  itemId: "item:db",
  runId,
  status: "waiting",
  title: "Which database should the session store use?",
  text: null,
});

it.effect.each([
  ["a peer that shows the question", true],
  ["an older peer that shows no card", false],
] as const)(
  "wakes a Bot once for each question its linked run asks and once when the run ends, from %s",
  ([, showsCard]) =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const threadId = ThreadId.make("thread:asking-on-mac");
        const runId = RunId.make("run:asking-on-mac");
        const run = yield* runThere({
          threadId,
          runId,
          title: "Pick a database",
          waiting: "waiting",
          items: [
            ...(showsCard ? [questionCard(runId)] : []),
            { type: "assistant_message", runId, text: "Used Postgres." },
          ],
        });
        const follower = yield* linkedRuns(bots, store, run.there);
        // A forwarded call retried with the same key returns the same run.
        yield* forwardedBy(follower, engineer, threadId, runId);
        yield* forwardedBy(follower, engineer, threadId, runId);

        const asked = yield* Queue.take(harness.sent);
        assert.include(
          asked.text,
          `[Your coding thread is waiting: Pick a database (${threadId} in environment ${mac}). Answer it if you can; otherwise text the user what it needs.]`,
        );
        assert.include(asked.text, `t3_pending_request, environmentId ${mac}`);
        if (showsCard) assert.include(asked.text, "Which database should the session store use?");

        yield* run.end;
        const ended = yield* Queue.take(harness.sent);
        assert.strictEqual(
          ended.text,
          `[Your coding thread is ready: Pick a database (${threadId} in environment ${mac}). Text the user now in one or two sentences: what's ready and its link.]\n\nUsed Postgres.`,
        );
        yield* harness.flushReactor(engineer);
      }),
    ),
);

it.effect("wakes a Bot once with its linked run unavailable when the thread there is gone", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      const threadId = ThreadId.make("thread:deleted-on-mac");
      const follower = yield* linkedRuns(bots, store, {
        waitForThread: () =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "Thread thread:deleted-on-mac was not found.",
            }),
          ),
      });
      yield* forwardedBy(follower, engineer, threadId, RunId.make("run:deleted-on-mac"));

      const wake = yield* Queue.take(harness.sent);
      assert.strictEqual(
        wake.text,
        `[Your coding thread stopped (unavailable): Unreadable thread (${threadId} in environment ${mac}). Text the user now in one or two sentences: what happened and its link.]\n\n(No final message.)\n\nError: Thread thread:deleted-on-mac was not found.`,
      );
      assert.deepStrictEqual(
        (yield* store.listTasksForBot(engineer.id)).map(({ targetThreadId, status }) => [
          targetThreadId,
          status,
        ]),
        [[threadId, "blocked"]],
      );
    }),
  ),
);

it.effect("follows a Bot's linked run again after a restart", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      const threadId = ThreadId.make("thread:on-mac");
      const runId = RunId.make("run:on-mac");
      yield* store.insertTask({
        kind: "thread",
        id: BotTaskId.make("task:before-restart"),
        requesterBotId: engineer.id,
        targetThreadId: threadId,
        watchedEnvironmentId: mac,
        brief: "",
        status: "open",
        result: null,
        watchedRunId: runId,
        parentTaskId: null,
        createdAt: DateTime.formatIso(at),
        closedAt: null,
      });
      const run = yield* runThere({
        threadId,
        runId,
        title: "Fix login on the Mac",
        waiting: null,
        items: [{ type: "assistant_message", runId, text: "Fixed it." }],
      });

      yield* (yield* linkedRuns(bots, store, run.there)).start();
      yield* run.end;
      const wake = yield* Queue.take(harness.sent);
      assert.strictEqual(wake.threadId, engineer.threadId);
      assert.include(wake.text, `(${threadId} in environment ${mac})`);
      assert.strictEqual(yield* taskStatus(bots, engineer, "task:before-restart"), "done");
    }),
  ),
);

it.effect(
  "wakes a Bot once when its linked thread comes to rest, not when a turn ends while a subagent still holds it",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const threadId = ThreadId.make("thread:reviewed-on-mac");
        const sentRunId = RunId.make("run:sent");
        const wokenRunId = RunId.make("run:woken-by-reviewers");
        const lookedAgain = yield* Deferred.make<void>();
        const rested = yield* Deferred.make<void>();
        let looks = 0;
        const follower = yield* linkedRuns(bots, store, {
          waitForThread: (_scope, _environmentId, wait) =>
            Effect.gen(function* () {
              const sentRunEnded = { threadId, runId: sentRunId, status: "completed" as const };
              // A peer without the option answers for the run alone.
              if (wait.untilDelegatedWorkSettled !== true)
                return { ...sentRunEnded, timedOut: false };
              looks += 1;
              if (looks === 1) return { ...sentRunEnded, timedOut: true };
              yield* Deferred.succeed(lookedAgain, undefined);
              yield* Deferred.await(rested);
              return {
                ...sentRunEnded,
                timedOut: false,
                resultRun: { runId: wokenRunId, status: "completed" as const },
              };
            }),
          readThread: () =>
            Effect.succeed({
              thread: { title: "Review the login fix", linkedPullRequest: null },
              recentRuns: [],
              items: [
                {
                  type: "assistant_message",
                  runId: sentRunId,
                  text: "Lint is clean. I'm waiting on the two reviewers.",
                },
                { type: "assistant_message", runId: wokenRunId, text: "Both reviews pass. PR #7." },
              ],
              nextPosition: null,
              hasMore: false,
            } as never),
        });
        yield* forwardedBy(follower, engineer, threadId, sentRunId);

        const atTurnEnd = yield* Effect.raceFirst(
          Deferred.await(lookedAgain).pipe(Effect.as(null)),
          Queue.take(harness.sent).pipe(Effect.map(({ text }) => text)),
        );
        assert.isNull(atTurnEnd);

        yield* Deferred.succeed(rested, undefined);
        const wake = yield* Queue.take(harness.sent);
        assert.strictEqual(
          wake.text,
          `[Your coding thread is ready: Review the login fix (${threadId} in environment ${mac}). Text the user now in one or two sentences: what's ready and its link.]\n\nBoth reviews pass. PR #7.`,
        );
        yield* harness.flushReactor(engineer);
        assert.strictEqual(yield* Queue.size(harness.sent), 0);
        assert.strictEqual((yield* bots.list({})).codingThreads[0]?.status, "done");
      }),
    ),
);

it.effect(
  "follows the latest run a Bot sent its linked thread, waking once with that run's result",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const threadId = ThreadId.make("thread:resent-on-mac");
        const firstRunId = RunId.make("run:first-ask");
        const latestRunId = RunId.make("run:latest-ask");
        const followingFirst = yield* Deferred.make<void>();
        const firstEnded = yield* Deferred.make<void>();
        const latestEnded = yield* Deferred.make<void>();
        const followedLatest = yield* Deferred.make<void>();
        const lookedAtFirstAgain = yield* Deferred.make<void>();
        let firstLooks = 0;
        const follower = yield* linkedRuns(bots, store, {
          waitForThread: (_scope, _environmentId, wait) =>
            Effect.gen(function* () {
              if (wait.runId === firstRunId) {
                firstLooks += 1;
                yield* Deferred.succeed(
                  firstLooks === 1 ? followingFirst : lookedAtFirstAgain,
                  undefined,
                );
                yield* Deferred.await(firstEnded);
              } else {
                yield* Deferred.succeed(followedLatest, undefined);
                yield* Deferred.await(latestEnded);
              }
              const runId = wait.runId ?? latestRunId;
              return {
                threadId,
                runId,
                status: "completed" as const,
                timedOut: false,
                resultRun: { runId, status: "completed" as const },
              };
            }),
          readThread: () =>
            Effect.succeed({
              thread: { title: "Polish the dialog", linkedPullRequest: null },
              recentRuns: [],
              items: [
                { type: "assistant_message", runId: firstRunId, text: "Moved the button." },
                { type: "assistant_message", runId: latestRunId, text: "Relabelled it too." },
              ],
              nextPosition: null,
              hasMore: false,
            } as never),
        });
        yield* forwardedBy(follower, engineer, threadId, firstRunId);
        yield* Deferred.await(followingFirst);
        yield* forwardedBy(follower, engineer, threadId, latestRunId);
        // Lets the second send's follow start while the first still waits, as it does in practice.
        yield* Effect.yieldNow;

        yield* Deferred.succeed(firstEnded, undefined);
        const next = yield* Effect.raceFirst(
          Deferred.await(followedLatest).pipe(Effect.as("followed the latest run")),
          Deferred.await(lookedAtFirstAgain).pipe(Effect.as("looked at the first run again")),
        );
        assert.strictEqual(next, "followed the latest run");
        assert.strictEqual(yield* Queue.size(harness.sent), 0);

        yield* Deferred.succeed(latestEnded, undefined);
        const wake = yield* Queue.take(harness.sent);

        assert.isTrue(wake.text.endsWith("\n\nRelabelled it too."));
        yield* harness.flushReactor(engineer);
        assert.strictEqual(yield* Queue.size(harness.sent), 0);
        assert.strictEqual((yield* bots.list({})).codingThreads[0]?.status, "done");
      }),
    ),
);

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
        assert.include(notice!.text, "make your final message exactly NO_REPLY");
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
  "wakes a Bot once when its coding thread comes to rest, not while a subagent or awaited job still holds it",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [rushu, scribe] = yield* createBots(bots, ["Rushu", "Scribe"]);
        const rizinId = harness.addThread("RIZIN");
        const rizin = harness.threads.get(rizinId)!;
        const briefRunId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: rizinId,
              runId: briefRunId,
              role: "user",
              text: "Build the lobby and the rankings.",
              createdBy: "agent",
              senderThreadId: rushu!.threadId,
            }),
          ),
        );
        const endRun = (runId: RunId, finalMessage: string) => {
          rizin.messages.push(
            message({
              id: harness.nextId("message"),
              threadId: rizinId,
              runId,
              role: "assistant",
              text: finalMessage,
              createdBy: "agent",
            }),
          );
          return Queue.offer(harness.events, runUpdated(rizinId, runId, "completed"));
        };

        rizin.subagents.push({ status: "running" });
        rizin.pendingBackgroundTasks.push({ kind: "command", taskId: "bash-1", awaited: true });
        yield* endRun(briefRunId, "Lobby committed; rankings are still with the implementer.");
        assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);

        const subagentRunId = RunId.make(harness.nextId("run"));
        rizin.subagents[0] = {
          status: "completed",
          completionDelivery: { state: "acknowledged", observedByRunId: subagentRunId },
        };
        yield* endRun(subagentRunId, "Rankings are in; waiting on the deploy.");
        assert.deepStrictEqual(yield* harness.sentUntilFlushed(scribe!), []);

        const deployRunId = RunId.make(harness.nextId("run"));
        rizin.pendingBackgroundTasks.length = 0;
        yield* endRun(deployRunId, "Lobby and rankings are live on build 8fd5f34.");
        yield* Queue.offer(harness.events, runUpdated(rizinId, deployRunId, "completed"));
        const wakes = yield* harness.sentUntilFlushed(scribe!);
        assert.deepStrictEqual(
          wakes.map(({ threadId, text }) => [threadId, text]),
          [
            [
              rushu!.threadId,
              `[Your coding thread is ready: RIZIN (${rizinId}). Text the user now in one or two sentences: what's ready and its link.]\n\nLobby and rankings are live on build 8fd5f34.`,
            ],
          ],
        );
        const { tasks } = yield* bots.listTasks({ botId: rushu!.id });
        assert.deepStrictEqual(
          tasks.map(({ targetThreadId, status }) => [targetThreadId, status]),
          [[rizinId, "done"]],
        );
      }),
    ),
);

it.effect(
  "asks a Bot that stays quiet about its finished coding thread once more, wakes it again after a failed wake turn, then stops",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [rushu, scribe] = yield* createBots(bots, ["Rushu", "Scribe"]);
        const rizinId = harness.addThread("RIZIN");
        const rizin = harness.threads.get(rizinId)!;
        rizin.pullRequestUrl = "https://github.com/acme/rizin/pull/88";
        const dm = harness.threads.get(rushu!.threadId)!;
        const finishRound = (brief: string, finalMessage: string) =>
          Effect.gen(function* () {
            const runId = RunId.make(harness.nextId("run"));
            yield* Queue.offer(
              harness.events,
              messageUpdated(
                message({
                  id: harness.nextId("message"),
                  threadId: rizinId,
                  runId,
                  role: "user",
                  text: brief,
                  createdBy: "agent",
                  senderThreadId: rushu!.threadId,
                }),
              ),
            );
            rizin.messages.push(
              message({
                id: harness.nextId("message"),
                threadId: rizinId,
                runId,
                role: "assistant",
                text: finalMessage,
                createdBy: "agent",
              }),
            );
            yield* Queue.offer(harness.events, runUpdated(rizinId, runId, "completed"));
            return yield* harness.sentUntilFlushed(scribe!);
          });
        const botAnswers = (
          runId: RunId,
          text: string,
          status: OrchestrationV2Run["status"] = "completed",
        ) =>
          Effect.gen(function* () {
            dm.messages.push(
              message({
                id: harness.nextId("message"),
                threadId: rushu!.threadId,
                runId,
                role: "assistant",
                text,
                createdBy: "agent",
              }),
            );
            yield* Queue.offer(harness.events, runUpdated(rushu!.threadId, runId, status));
            return yield* harness.sentUntilFlushed(scribe!);
          });
        const runOf = (sent: ThreadManagement.ThreadManagementSendInput) =>
          dm.messages.find(({ id }) => id === sent.messageId)!.runId!;

        const [wake] = yield* finishRound(
          "Ship the lobby.",
          "Lobby is live at https://rizin.example.com/lobby.",
        );
        assert.strictEqual(
          wake!.text,
          `[Your coding thread is ready: RIZIN (${rizinId}). Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://github.com/acme/rizin/pull/88 https://rizin.example.com/lobby\n\nLobby is live at https://rizin.example.com/lobby.`,
        );
        const [reask] = yield* botAnswers(runOf(wake!), "NO_REPLY");
        assert.strictEqual(
          reask!.text,
          `[You haven't told the user about your coding thread yet: RIZIN (${rizinId}). Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://github.com/acme/rizin/pull/88 https://rizin.example.com/lobby`,
        );
        assert.deepStrictEqual(yield* botAnswers(runOf(wake!), "NO_REPLY"), []);
        assert.deepStrictEqual(yield* botAnswers(runOf(reask!), "**NO_REPLY**."), []);
        assert.deepStrictEqual(yield* botAnswers(runOf(reask!), ""), []);

        const [nextWake] = yield* finishRound("Add rankings.", "Rankings are live.");
        assert.deepStrictEqual(
          yield* botAnswers(runOf(nextWake!), "Rankings are live in PR #88."),
          [],
        );

        const [stoppedWake] = yield* finishRound("Add chat.", "Chat is live.");
        assert.deepStrictEqual(yield* botAnswers(runOf(stoppedWake!), "", "interrupted"), []);

        const [failedWake] = yield* finishRound("Add search.", "Search is live.");
        const [retriedWake] = yield* botAnswers(runOf(failedWake!), "", "failed");
        assert.strictEqual(retriedWake!.text, failedWake!.text);
        assert.deepStrictEqual(yield* botAnswers(runOf(retriedWake!), "", "failed"), []);
      }),
    ),
);

it.effect("returns a help result only to the asker, and asks it once more if it stays quiet", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [navani, shallan, scribe] = yield* createBots(bots, ["Navani", "Shallan", "Scribe"]);
      const dm = harness.threads.get(navani!.threadId)!;
      const help = yield* bots.createTask({
        fromBotId: navani!.id,
        to: shallan!.slug,
        brief: "Design the lobby.",
      });
      const [brief] = yield* harness.sentUntilFlushed(scribe!);
      assert.strictEqual(brief!.messageId.split(":")[0], "bot-help");

      yield* bots.done({
        fromBotId: shallan!.id,
        taskId: help.task.id,
        result: `The lobby design is ready. ${"x".repeat(2_000)}`,
        link: "https://example.com/pages/lobby.html",
        userFollowedHere: false,
      });
      const [result] = yield* harness.sentUntilFlushed(scribe!);
      assert.strictEqual(result!.threadId, navani!.threadId);
      assert.isTrue(
        result!.text.startsWith(
          `[Help from Bot: Shallan (shallan), task ${help.task.id}, done. Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://example.com/pages/lobby.html\n\nThe lobby design is ready.`,
        ),
      );
      assert.isTrue(result!.text.endsWith(" [cut]"));
      assert.isBelow(result!.text.length, 1_300);

      const resultRunId = dm.messages.find(({ id }) => id === result!.messageId)!.runId!;
      dm.messages.push(
        message({
          id: harness.nextId("message"),
          threadId: navani!.threadId,
          runId: resultRunId,
          role: "assistant",
          text: "NO_REPLY",
          createdBy: "agent",
        }),
      );
      yield* Queue.offer(harness.events, runUpdated(navani!.threadId, resultRunId, "completed"));
      const [reask] = yield* harness.sentUntilFlushed(scribe!);
      assert.strictEqual(
        reask!.text,
        `[You haven't told the user what Shallan found yet (task ${help.task.id}). Text the user now in one or two sentences: what's ready and its link.]\n\nLinks: https://example.com/pages/lobby.html`,
      );
    }),
  ),
);

it.effect(
  "wakes a Bot to text the user about a card its coding thread asks, which only they answer",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const codingThreadId = harness.addThread("Pick a plan");
        const runId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: codingThreadId,
              runId,
              role: "user",
              text: "Set up billing.",
              createdBy: "agent",
              senderThreadId: engineer.threadId,
            }),
          ),
        );
        yield* Queue.offer(harness.events, {
          id: EventId.make("event"),
          threadId: codingThreadId,
          runId,
          occurredAt: at,
          type: "runtime-request.updated",
          payload: {
            id: RuntimeRequestId.make("request:plan"),
            nodeId: NodeId.make("node:plan"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "card",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: at,
            resolvedAt: null,
          },
        });

        const [wake] = yield* harness.sentUntilFlushed(engineer);
        assert.include(
          wake!.text,
          `[Your coding thread is waiting: Pick a plan (${codingThreadId}). Answer it if you can; otherwise text the user what it needs.]`,
        );
        assert.include(wake!.text, "Waiting on the user to answer a card request; only they can.");
        assert.notInclude(wake!.text, "t3_pending_request");
      }),
    ),
);

it.effect(
  "holds a Bot's thread on the coding thread it set working, and wakes it before letting go",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [engineer, scribe] = yield* createBots(bots, ["Engineer", "Scribe"]);
        const awaitedBy = (bot: BotRecord) =>
          harness.dispatched
            .flatMap((command) =>
              command.type === "thread.awaited-bot-tasks.set" && command.threadId === bot.threadId
                ? [command.awaitedBotTasks.map(({ description }) => description)]
                : [],
            )
            .at(-1) ?? [];

        const codingThreadId = harness.addThread("Fix login");
        const codingRunId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: codingThreadId,
              runId: codingRunId,
              role: "user",
              text: "Fix the login redirect.\n\nThe callback drops the next param.",
              createdBy: "agent",
              senderThreadId: engineer!.threadId,
            }),
          ),
        );
        yield* harness.flushReactor(scribe!);
        assert.deepStrictEqual(awaitedBy(engineer!), ["Fix the login redirect."]);

        let awaitedAtWake: ReadonlyArray<string> = [];
        harness.afterNextSend(() =>
          Effect.sync(() => {
            awaitedAtWake = awaitedBy(engineer!);
          }),
        );
        yield* Queue.offer(harness.events, runUpdated(codingThreadId, codingRunId, "completed"));
        const [wake] = yield* harness.sentUntilFlushed(scribe!);
        assert.strictEqual(wake!.threadId, engineer!.threadId);
        assert.deepStrictEqual(awaitedAtWake, ["Fix the login redirect."]);
        assert.deepStrictEqual(awaitedBy(engineer!), []);
      }),
    ),
);

it.effect(
  "lets a Bot's thread go when the user stops it, and leaves the coding thread running",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const [engineer, scribe] = yield* createBots(bots, ["Engineer", "Scribe"]);
        const codingThreadId = harness.addThread("Fix login");
        const codingRunId = RunId.make(harness.nextId("run"));
        yield* Queue.offer(
          harness.events,
          messageUpdated(
            message({
              id: harness.nextId("message"),
              threadId: codingThreadId,
              runId: codingRunId,
              role: "user",
              text: "Fix the login redirect.",
              createdBy: "agent",
              senderThreadId: engineer!.threadId,
            }),
          ),
        );

        yield* Queue.offer(harness.events, userStopped(engineer!.threadId));
        yield* Queue.offer(harness.events, runUpdated(codingThreadId, codingRunId, "completed"));
        yield* harness.flushReactor(scribe!);

        const awaited = harness.dispatched.findLast(
          (command) =>
            command.type === "thread.awaited-bot-tasks.set" &&
            command.threadId === engineer!.threadId,
        );
        assert.deepStrictEqual(
          awaited?.type === "thread.awaited-bot-tasks.set" ? awaited.awaitedBotTasks : undefined,
          [],
        );
        const { tasks } = yield* bots.listTasks({ botId: engineer!.id });
        assert.deepStrictEqual(
          tasks.flatMap((task) =>
            task.kind === "thread" && task.targetThreadId === codingThreadId ? [task.status] : [],
          ),
          ["cancelled"],
        );
        assert.deepStrictEqual(
          harness.dispatched.filter(
            (command) =>
              (command.type === "thread.stop" || command.type === "run.interrupt") &&
              command.threadId === codingThreadId,
          ),
          [],
        );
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

/** Alpha asks Beta for help, and Beta closes it from the turn its brief started. */
const closeHelp = (
  harness: Harness,
  bots: BotService.BotService["Service"],
  input: {
    readonly userFollowedHere: boolean;
    /** The user wrote in Beta's turn, so its chat shows that turn. */
    readonly shown: boolean;
    readonly beforeDone?: (alpha: BotRecord) => Effect.Effect<unknown, BotError>;
  },
) =>
  Effect.gen(function* () {
    yield* bots.start();
    const [alpha, beta, scribe] = yield* createBots(bots, ["Alpha", "Beta", "Scribe"]);
    const { task, delivery } = yield* bots.createTask({
      fromBotId: alpha!.id,
      to: beta!.slug,
      brief: "Draft the release notes.",
    });
    harness.runs.set(delivery.runId, runRecord(beta!.threadId, delivery.runId, "running"));
    if (input.shown) {
      harness.threads.get(beta!.threadId)!.messages.push(
        message({
          id: harness.nextId("message"),
          threadId: beta!.threadId,
          runId: delivery.runId,
          role: "user",
          text: "Keep them short.",
          createdBy: "user",
        }),
      );
    }
    yield* input.beforeDone?.(alpha!) ?? Effect.void;
    yield* harness.sentUntilFlushed(scribe!);
    yield* bots.done({
      fromBotId: beta!.id,
      taskId: task.id,
      result: "The notes are ready.",
      link: "https://example.com/notes",
      userFollowedHere: input.userFollowedHere,
    });
    /** Ends a Bot's run, and returns what woke which Bot before the reactor went quiet. */
    const endRun = (
      bot: BotRecord,
      runId: RunId,
      status: OrchestrationV2Run["status"],
      text = "",
    ) =>
      Effect.gen(function* () {
        if (text !== "") reply(harness, bot, runId, text);
        yield* Queue.offer(harness.events, runUpdated(bot.threadId, runId, status));
        const sent = yield* harness.sentUntilFlushed(scribe!);
        return sent.map((wake) => ({
          bot: wake.threadId === alpha!.threadId ? "alpha" : "beta",
          header: wake.text.split("]")[0]!,
          text: wake.text,
          hidden: wake.messageId.startsWith("bot-help:"),
          runId: harness.threads
            .get(wake.threadId)!
            .messages.find(({ id }) => id === wake.messageId)!.runId!,
        }));
      });
    return { alpha: alpha!, beta: beta!, scribe: scribe!, task, runId: delivery.runId, endRun };
  });

it.effect(
  "lets the helper report a task the user followed in its chat, then gives the asker the result to use",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const { alpha, beta, scribe, task, runId, endRun } = yield* closeHelp(harness, bots, {
          userFollowedHere: true,
          shown: true,
        });
        yield* harness.flushReactor(scribe);
        assert.deepStrictEqual(heldOn(harness, alpha), ["Draft the release notes."]);

        const [wake, ...others] = yield* endRun(beta, runId, "completed", "The notes are ready.");
        assert.deepStrictEqual(others, []);
        assert.strictEqual(wake!.bot, "alpha");
        assert.include(wake!.header, "The user already has this from Beta.");
        assert.include(wake!.text, "https://example.com/notes");
        assert.deepStrictEqual(heldOn(harness, alpha), []);
        assert.strictEqual(yield* taskStatus(bots, alpha, task.id), "done");
        // Nothing is owed, so the asker may stay silent.
        assert.deepStrictEqual(yield* endRun(alpha, wake!.runId, "completed", "NO_REPLY"), []);
      }),
    ),
);

it.effect("has a helper whose turn the user can't see report in one they can", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const { beta, runId, endRun } = yield* closeHelp(harness, bots, {
        userFollowedHere: true,
        shown: false,
      });
      const [ask, ...others] = yield* endRun(beta, runId, "completed", "The notes are ready.");
      assert.deepStrictEqual(others, []);
      assert.deepStrictEqual([ask!.bot, ask!.hidden], ["beta", false]);
      assert.include(ask!.text, "https://example.com/notes");
      const after = yield* endRun(beta, ask!.runId, "completed", "The notes are ready.");
      assert.deepStrictEqual(
        after.map(({ bot, header }) => [bot, header.includes("The user already has this")]),
        [["alpha", true]],
      );
    }),
  ),
);

it.effect.each([
  { name: "is stopped or fails", status: "interrupted", text: "" },
  { name: "stays silent", status: "completed", text: "NO_REPLY" },
] as const)("has the asker report when the helper's own report $name", ({ status, text }) =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const { alpha, beta, scribe, task, runId, endRun } = yield* closeHelp(harness, bots, {
        userFollowedHere: true,
        shown: true,
      });
      yield* harness.flushReactor(scribe);
      const [wake, ...others] = yield* endRun(beta, runId, status, text);
      assert.deepStrictEqual(others, []);
      assert.deepStrictEqual(
        [wake!.bot, wake!.header],
        [
          "alpha",
          `[Help from Bot: Beta (beta), task ${task.id}, done. Text the user now in one or two sentences: what's ready and its link.`,
        ],
      );
      assert.include(wake!.text, "The notes are ready.");
      const [reask] = yield* endRun(alpha, wake!.runId, "completed", "NO_REPLY");
      assert.include(reask!.header, "You haven't told the user what Beta found yet");
    }),
  ),
);

it.effect("has the asker report a result whose helper was reporting when the server stopped", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const { alpha, scribe, task } = yield* closeHelp(harness, bots, {
        userFollowedHere: true,
        shown: true,
      });
      yield* harness.flushReactor(scribe);
      yield* bots.start();
      const [wake, ...others] = yield* harness.sentUntilFlushed(scribe);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(wake!.threadId, alpha.threadId);
      assert.include(wake!.text, "Text the user now");
      assert.include(wake!.text, "The notes are ready.");
      assert.strictEqual(yield* taskStatus(bots, alpha, task.id), "done");
    }),
  ),
);

it.effect.each([{ name: "stopped" }, { name: "archived" }] as const)(
  "has the helper report, and wakes nobody else, when the Bot that asked was $name",
  ({ name }) =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const { alpha, beta, runId, endRun } = yield* closeHelp(harness, bots, {
          userFollowedHere: false,
          shown: true,
          beforeDone: (asker) =>
            name === "archived"
              ? bots.update({ botId: asker.id, archived: true })
              : Queue.offer(harness.events, userStopped(asker.threadId)),
        });
        const [ask, ...others] = yield* endRun(beta, runId, "completed", "Anything else?");
        assert.deepStrictEqual(others, []);
        assert.deepStrictEqual([ask!.bot, ask!.hidden], ["beta", false]);
        assert.include(ask!.text, "The notes are ready.");
        assert.deepStrictEqual(
          yield* endRun(beta, ask!.runId, "completed", "The notes are ready."),
          [],
        );
        assert.deepStrictEqual(heldOn(harness, alpha), []);
      }),
    ),
);

it.effect("shows the user work that finishes after the task it served closed", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [alpha, beta, scribe] = yield* createBots(bots, ["Alpha", "Beta", "Scribe"]);
      const { task, delivery } = yield* bots.createTask({
        fromBotId: alpha!.id,
        to: beta!.slug,
        brief: "Fix the login redirect.",
      });
      harness.runs.set(delivery.runId, runRecord(beta!.threadId, delivery.runId, "running"));
      const codingThreadId = harness.addThread("Fix login");
      const codingRunId = RunId.make(harness.nextId("run"));
      yield* Queue.offer(
        harness.events,
        messageUpdated(
          message({
            id: harness.nextId("message"),
            threadId: codingThreadId,
            runId: codingRunId,
            role: "user",
            text: "Fix the login redirect.",
            createdBy: "agent",
            senderThreadId: beta!.threadId,
          }),
        ),
      );
      yield* harness.sentUntilFlushed(scribe!);
      yield* bots.done({
        fromBotId: beta!.id,
        taskId: task.id,
        result: "The fix is on its way.",
        userFollowedHere: false,
      });
      yield* harness.sentUntilFlushed(scribe!);

      yield* Queue.offer(harness.events, runUpdated(codingThreadId, codingRunId, "completed"));
      const [late, ...others] = yield* harness.sentUntilFlushed(scribe!);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(late!.threadId, beta!.threadId);
      assert.isFalse(late!.messageId.startsWith("bot-help:"));
      assert.include(late!.text, "Text the user now");
    }),
  ),
);

const watchedPullRequest = (checksPending: boolean): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/shop",
  number: 7,
  url: "https://github.com/acme/shop/pull/7",
  source: "agent",
  linkedAt: "2026-11-26T00:00:00.000Z",
  snapshot: null,
  stack: null,
  watch: {
    startedAt: "2026-11-26T00:00:00.000Z",
    headSha: null,
    failedChecks: [],
    passed: !checksPending,
    passedChecks: [],
    remarksThrough: "2026-11-26T00:00:00.000Z",
    remarkIds: [],
    conflicting: false,
    wakes: 0,
    checksPending,
  },
});

/** `bot` sends a new coding thread work; `report` ends a run there with a final message. */
const sendCodingThread = Effect.fn("sendCodingThread")(function* (
  harness: Harness,
  bot: BotRecord,
  title: string,
) {
  const threadId = harness.addThread(title);
  const thread = harness.threads.get(threadId)!;
  const firstRunId = RunId.make(harness.nextId("run"));
  yield* Queue.offer(
    harness.events,
    messageUpdated(
      message({
        id: harness.nextId("message"),
        threadId,
        runId: firstRunId,
        role: "user",
        text: "Fix the checkout total.",
        createdBy: "agent",
        senderThreadId: bot.threadId,
      }),
    ),
  );
  const report = (text: string, runId = RunId.make(harness.nextId("run"))) => {
    thread.messages.push(
      message({
        id: harness.nextId("message"),
        threadId,
        runId,
        role: "assistant",
        text,
        createdBy: "agent",
      }),
    );
    return Queue.offer(harness.events, runUpdated(threadId, runId, "completed"));
  };
  return { thread, threadId, firstRunId, report };
});

it.effect("keeps a coding thread's task open while its pull request's checks still run", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [engineer, scribe] = yield* createBots(bots, ["Engineer", "Scribe"]);
      const work = yield* sendCodingThread(harness, engineer!, "Fix checkout");
      work.thread.pullRequests = [watchedPullRequest(true)];
      yield* work.report("Pushed. The checks are still running.", work.firstRunId);
      yield* harness.flushReactor(scribe!);
      const { tasks } = yield* bots.listTasks({ botId: engineer!.id });
      assert.deepStrictEqual(
        tasks.map(({ status }) => status),
        ["open"],
      );

      work.thread.pullRequests = [watchedPullRequest(false)];
      yield* work.report("The checks passed.");
      const [wake, ...others] = yield* harness.sentUntilFlushed(scribe!);
      assert.deepStrictEqual(others, []);
      assert.strictEqual(wake!.threadId, engineer!.threadId);
      assert.include(wake!.text, "The checks passed.");
    }),
  ),
);

it.effect("tells a Bot what its coding thread reported after the task closed, once, unwoken", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      yield* bots.start();
      const [engineer, scribe] = yield* createBots(bots, ["Engineer", "Scribe"]);
      const work = yield* sendCodingThread(harness, engineer!, "Fix checkout");
      yield* work.report("The total is fixed.", work.firstRunId);
      const old = yield* sendCodingThread(harness, scribe!, "Old work");
      yield* old.report("Reported weeks ago.", old.firstRunId);
      yield* harness.sentUntilFlushed(scribe!);
      const store = yield* BotStore.BotStore;
      // Closed before T3 recorded which run closed a task.
      yield* store.insertTask({
        kind: "thread",
        id: BotTaskId.make("task:old"),
        requesterBotId: engineer!.id,
        targetThreadId: old.threadId,
        watchedEnvironmentId: null,
        watchedRunId: old.firstRunId,
        parentTaskId: null,
        brief: "Old work.",
        status: "done",
        result: "Reported weeks ago.",
        createdAt: "2026-11-01T00:00:00.000Z",
        closedAt: "2026-11-01T01:00:00.000Z",
      });
      yield* Queue.offer(harness.events, {
        id: EventId.make("event"),
        threadId: old.threadId,
        occurredAt: at,
        type: "thread.pull-request-link-updated",
        payload: watchedPullRequest(false),
      });
      assert.notInclude(yield* nextPrompt(engineer!), "The total is fixed.");

      yield* work.report("Rounded the tax too.");
      yield* work.report("Rounded the tax and added a test.");
      yield* harness.flushReactor(scribe!);

      const told = yield* nextPrompt(engineer!);
      assert.notInclude(told, "Reported weeks ago.");
      assert.include(told, `Coding thread "Fix checkout"`);
      assert.include(told, "Rounded the tax and added a test.");
      assert.notInclude(told, "Rounded the tax too.");
      assert.notInclude(yield* nextPrompt(engineer!), "Rounded the tax and added a test.");
    }).pipe(Effect.provide(layerBotHarnessResolver)),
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
