import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  BotAvatarReference,
  BotExchangeId,
  type BotExchangeStatus,
  type BotId,
  type BotListResult,
  type BotRecord,
  BotSlug,
  ClaudeSettings,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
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
import * as ServerSettings from "../serverSettings.ts";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as LinkedRunFollower from "../peer/LinkedRunFollower.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as BotFolders from "./BotFolders.ts";
import { layerBotHarnessResolver, resolveBotHarnessProfile } from "./BotHarnessProfile.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const at = DateTime.makeUnsafe("2026-11-26T00:00:00.000Z");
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
  modelSelection: ModelSelection;
  runtimeMode: OrchestrationV2ThreadShell["runtimeMode"];
  readonly messages: Array<OrchestrationV2ConversationMessage>;
  pullRequestUrl: string | null;
  /** Threads in linked environments that tasks this thread delegated run in. */
  readonly remoteChildren: Array<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>;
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

const runUpdated = (
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
): OrchestrationV2DomainEvent => ({
  id: EventId.make("event"),
  threadId,
  runId,
  occurredAt: at,
  type: "run.updated",
  payload: {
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
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  },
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

/** The ways a person answers in a Bot's thread, as the reactor sees them. */
const humanInputs = {
  "a typed message": (threadId: ThreadId, now: DateTime.Utc) =>
    messageUpdated({
      ...message({
        id: "message:typed",
        threadId,
        runId: RunId.make("run:typed"),
        role: "user",
        text: "Carry on.",
        createdBy: "user",
      }),
      createdAt: now,
    }),
  "an answer to a question card": (
    threadId: ThreadId,
    now: DateTime.Utc,
  ): OrchestrationV2DomainEvent => ({
    id: EventId.make("event"),
    threadId,
    occurredAt: now,
    type: "runtime-request.updated",
    payload: {
      id: RuntimeRequestId.make("request:question"),
      nodeId: NodeId.make("node:question"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "resolved",
      responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session") },
      createdAt: now,
      resolvedAt: now,
    },
  }),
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
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const threads = new Map<ThreadId, FakeThread>();
  const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const bootstraps: Array<ProjectService.ProjectBootstrapInput> = [];
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let backingProjectId: ProjectId | null = null;
  let heldThreadReads: Deferred.Deferred<void> | null = null;
  const accepted = new Map<string, RunId>();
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
      modelSelection: threadModelSelection,
      runtimeMode,
      messages: [],
      pullRequestUrl: null,
      remoteChildren: [],
    });
    return threadId;
  };

  const threadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.sync(() => {
        const thread = threads.get(threadId);
        return thread === undefined
          ? null
          : ({
              id: threadId,
              projectId: thread.projectId,
              title: thread.title,
              status: thread.status,
              modelSelection: thread.modelSelection,
              runtimeMode: thread.runtimeMode,
              pendingRequests: [],
              lineage: {
                relationshipToParent: thread.relationshipToParent,
                parentThreadId: thread.parentThreadId,
              },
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
      Effect.gen(function* () {
        if (heldThreadReads !== null) yield* Deferred.await(heldThreadReads);
        const thread = threads.get(threadId)!;
        const messageIds = filter?.messageIds;
        return {
          thread: {
            title: thread.title,
            linkedPullRequest:
              thread.pullRequestUrl === null ? null : { url: thread.pullRequestUrl },
          },
          messages:
            messageIds === undefined
              ? thread.messages
              : thread.messages.filter((candidate) => messageIds.includes(candidate.id)),
          turnItems: [],
          runtimeRequests: [],
          subagents: thread.remoteChildren.map((remoteChild) => ({ remoteChild })),
        } as never;
      }),
    sendToThread: (input) =>
      Effect.gen(function* () {
        // A command sent again replays its receipt: no second message or run.
        const replayed = accepted.get(input.commandId);
        if (replayed !== undefined) return { run: { id: replayed } } as never;
        const runId = RunId.make(nextId("run"));
        accepted.set(input.commandId, runId);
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
        return { run: { id: runId } } as never;
      }),
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command);
        const thread = "threadId" in command ? threads.get(command.threadId) : undefined;
        if (command.type === "thread.model-selection.set" && thread !== undefined) {
          thread.modelSelection = command.modelSelection;
        }
        if (command.type === "thread.runtime-mode.set" && thread !== undefined) {
          thread.runtimeMode = command.runtimeMode;
        }
        return {} as never;
      }),
    streamDomainEvents: Stream.fromQueue(events),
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

  const layer = BotService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        BotStore.layerMemory,
        BotFolders.layer.pipe(
          Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
        projectsLayer,
        launchLayer,
        threadsLayer,
        Layer.mock(ThreadSearch.ThreadSearch)({}),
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
    events,
    threads,
    launches,
    bootstraps,
    dispatched,
    addThread,
    nextId,
    sentUntilFlushed,
    flushReactor,
    holdThreadReads: Effect.fn(function* () {
      const gate = yield* Deferred.make<void>();
      heldThreadReads = gate;
      return Deferred.succeed(gate, undefined).pipe(Effect.asVoid);
    }),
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
    Scope.Scope | FileSystem.FileSystem | Path.Path | BotStore.BotStore | BotFolders.BotFolders
  >,
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    return yield* Effect.gen(function* () {
      return yield* body(harness, yield* BotService.BotService, yield* BotStore.BotStore);
    }).pipe(Effect.scoped, Effect.provide(harness.layer));
  }).pipe(Effect.provide(NodeServices.layer));

const readBot = (store: BotStore.BotStore["Service"], bot: BotRecord) =>
  store.get(bot.id).pipe(Effect.map(Option.getOrThrow));

const exchangeStatus = (store: BotStore.BotStore["Service"], bot: BotRecord, exchangeId: string) =>
  store
    .listExchangesForBot(bot.id)
    .pipe(
      Effect.map((exchanges) => exchanges.find((exchange) => exchange.id === exchangeId)?.status),
    );

it.effect("creates bots with unique slugs, one primary, an idle thread and seeded documents", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const updates = yield* bots.subscribeList({}).pipe(Stream.toQueue({ capacity: "unbounded" }));
      assert.deepStrictEqual(yield* Queue.take(updates), {
        bots: [],
        availableMcpServers: [],
        backingProjectId: null,
        codingThreads: [],
      });

      const engineer = (yield* bots.create({
        name: "Engineer",
        modelSelection,
        role: "Ships code",
      })).bot;
      assert.strictEqual(engineer.slug, "engineer");
      assert.isTrue(engineer.isPrimary);
      assert.deepStrictEqual(engineer.proactive, DEFAULT_BOT_PROACTIVE_CONFIG);
      assert.deepStrictEqual(engineer.tools, [
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "Bash",
        "WebSearch",
        "WebFetch",
        "AskUserQuestion",
      ]);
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
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(writer.bot.folderPath, "NOW.md")),
        "- Draft the 2.0 notes.",
      );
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
      assert.include(
        yield* fileSystem.readFileString(path.join(engineerFolder, "SOUL.md")),
        "Ships code",
      );
      const agentsFile = yield* fileSystem.readFileString(path.join(engineerFolder, "AGENTS.md"));
      assert.include(agentsFile, "`SOUL.md`");
      assert.include(agentsFile, "`notes/`");
      assert.notInclude(agentsFile, "You are");
      assert.isTrue(yield* fileSystem.exists(path.join(engineerFolder, "notes")));
      assert.isTrue(yield* fileSystem.exists(path.join(harness.baseDir, "bots", "_shared")));
      // Empty, so a fresh primary Bot doesn't start background check-ins.
      for (const file of ["NOW.md", "HEARTBEAT.md"]) {
        assert.strictEqual(yield* fileSystem.readFileString(path.join(engineerFolder, file)), "");
      }
      yield* fileSystem.remove(path.join(engineerFolder, "NOW.md"));
      yield* bots.get({ botId: engineer.id });
      assert.strictEqual(yield* fileSystem.readFileString(path.join(engineerFolder, "NOW.md")), "");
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
  "updates a bot and its thread, archives it, and deletes it while keeping its folder",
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

        const checkInThreadId = ThreadId.make("thread:bot-scout:check-in");
        yield* store.setHeartbeatThreadId({ botId: scout.id, threadId: checkInThreadId });
        assert.deepStrictEqual(yield* bots.delete({ botId: scout.id }), { botId: scout.id });
        assert.deepStrictEqual(
          harness.dispatched
            .slice(-2)
            .map((command) => [command.type, "threadId" in command ? command.threadId : null]),
          [
            ["thread.delete", scout.threadId],
            ["thread.delete", checkInThreadId],
          ],
        );
        assert.strictEqual(
          (yield* bots.get({ botId: scout.id }).pipe(Effect.flip)).code,
          "bot_not_found",
        );
        assert.isTrue(yield* fileSystem.exists(path.join(scout.folderPath, "MEMORY.md")));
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
  "builds a harness profile only for bot threads, with the bot's tools, MCP servers and auth",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(
          path.join(harness.home, ".claude.json"),
          JSON.stringify({
            projects: { "/repo": { allowedTools: [] } },
            mcpServers: {
              github: {
                command: "github-mcp",
                args: ["serve"],
                env: { GITHUB_TOKEN: "secret-token" },
              },
              linear: {
                type: "http",
                url: "https://mcp.linear.app",
                headers: { Authorization: "Bearer secret-header" },
              },
              broken: { type: "stdio" },
            },
          }),
        );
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
          tools: ["Read", "Bash"],
          mcpServerNames: ["github", "linear"],
          customMcpServers: { linear: { type: "sse", url: "https://linear.internal/sse" } },
          documents: {
            soul: "I ship small PRs.",
            now: "- Waiting on review of PR 42.",
            memory: "- The repo uses vp.",
          },
        })).bot;
        const reviewer = (yield* bots.create({
          name: "Reviewer",
          role: "Reviews PRs",
          modelSelection,
        })).bot;

        const available = (yield* bots.list({})).availableMcpServers;
        assert.deepStrictEqual(available, [
          { name: "github", transport: "stdio" },
          { name: "linear", transport: "http" },
        ]);
        assert.notInclude(JSON.stringify(available), "secret");

        assert.isTrue(
          Option.isNone(yield* resolveBotHarnessProfile(harness.addThread("Repo work"))),
        );

        const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(engineer.threadId));
        assert.strictEqual(profile.botId, engineer.id);
        assert.strictEqual(profile.systemPromptMode, "custom");
        assert.deepStrictEqual(profile.tools, ["Read", "Bash"]);
        assert.deepStrictEqual(profile.mcpServers, {
          github: {
            type: "stdio",
            command: "github-mcp",
            args: ["serve"],
            env: { GITHUB_TOKEN: "secret-token" },
          },
          linear: { type: "sse", url: "https://linear.internal/sse" },
        });
        assert.deepStrictEqual(profile.authSettings, {
          apiKeyHelper: "/usr/local/bin/anthropic-key",
          anthropicBaseUrl: "https://gateway.example.com",
        });
        assert.deepStrictEqual(profile.additionalDirectories, [
          path.join(harness.baseDir, "bots", "_shared"),
        ]);
        assert.include(profile.staticInstructions, "bot_message");
        assert.include(profile.staticInstructions, "[From Bot: ...]");
        const codingWorkLines = (
          profile.staticInstructions.split("## Coding work").at(1) ?? ""
        ).split("\n");
        const linesNaming = (tool: string) =>
          codingWorkLines.filter((line) => line.includes(`\`${tool}\``));
        const [threadRoute = "", ...otherThreadRoutes] = linesNaming("t3_thread_launch");
        const [subagentRoute = "", ...otherSubagentRoutes] = linesNaming("delegate_task");
        assert.isEmpty(otherThreadRoutes);
        assert.isEmpty(otherSubagentRoutes);
        assert.include(threadRoute, "`environmentId`");
        assert.include(threadRoute, "`[Coding thread update: ...]`");
        assert.include(
          threadRoute,
          "The user has asked you to launch one whenever your work needs it.",
        );
        assert.lengthOf(linesNaming("t3_thread_organize"), 1);
        assert.include(subagentRoute, "in your folder");
        assert.notInclude(codingWorkLines.join("\n"), "target.environmentId");
        assert.notInclude(codingWorkLines.join("\n"), "git worktree");
        assert.isTrue(
          codingWorkLines.some(
            (line) => line.includes("complete brief") && line.includes("end your turn"),
          ),
        );
        assert.include(profile.staticInstructions, "notes/<topic>.md");
        assert.include(profile.staticInstructions, "bot_search_history");
        assert.include(profile.dynamicContext, `- Folder: ${engineer.folderPath}`);
        const soulAt = profile.dynamicContext.indexOf("I ship small PRs.");
        const nowAt = profile.dynamicContext.indexOf("## NOW.md\n\n- Waiting on review of PR 42.");
        const memoryAt = profile.dynamicContext.indexOf("- The repo uses vp.");
        assert.isTrue(soulAt !== -1 && soulAt < nowAt && nowAt < memoryAt);
        assert.notInclude(profile.dynamicContext, "## Memory housekeeping");
        assert.include(
          profile.dynamicContext,
          "| engineer (you, primary) | Engineer | Ships code |",
        );
        assert.include(profile.dynamicContext, "| reviewer | Reviewer | Reviews PRs |");

        const housekeepingFor = (documents: { now?: string; memory?: string }) =>
          bots.update({ botId: engineer.id, documents }).pipe(
            Effect.andThen(resolveBotHarnessProfile(engineer.threadId)),
            Effect.map((resolved) => Option.getOrThrow(resolved).dynamicContext),
            Effect.map((context) => context.slice(context.indexOf("## Memory housekeeping"))),
          );
        // 1,025 two-byte characters: under the cap in characters, over it in UTF-8 bytes.
        const nowOverCap = yield* housekeepingFor({ now: "é".repeat(1_025) });
        assert.match(nowOverCap, /^## Memory housekeeping\n\n- `NOW\.md` is 2050 bytes/);
        assert.notInclude(nowOverCap, "`MEMORY.md`");
        const bothOverCap = yield* housekeepingFor({ memory: "x".repeat(4_097) });
        assert.include(bothOverCap, "`NOW.md` is 2050 bytes");
        assert.include(bothOverCap, "`MEMORY.md` is 4097 bytes, over its 4096-byte soft cap");
        const underCap = yield* housekeepingFor({ now: "", memory: "x".repeat(4_096) });
        assert.notInclude(underCap, "Memory housekeeping");

        yield* bots.update({
          botId: engineer.id,
          tools: ["Read", "Write", "Edit", "Bash", "Grep", "WebFetch"],
          documents: { now: "- Ship 2.0.", heartbeat: "- Watch CI on main." },
        });
        yield* bots.update({ botId: reviewer.id, documents: { heartbeat: "- Watch reviews." } });
        const primaryContext = Option.getOrThrow(
          yield* resolveBotHarnessProfile(engineer.threadId),
        ).dynamicContext;
        assert.include(primaryContext, "## HEARTBEAT.md\n\n- Watch CI on main.");
        const specialistContext = Option.getOrThrow(
          yield* resolveBotHarnessProfile(reviewer.threadId),
        ).dynamicContext;
        assert.notInclude(specialistContext, "HEARTBEAT.md");

        const scoutThreadId = harness.addThread("Engineer check-in");
        yield* store.setHeartbeatThreadId({ botId: engineer.id, threadId: scoutThreadId });
        const scout = Option.getOrThrow(yield* resolveBotHarnessProfile(scoutThreadId));
        assert.strictEqual(scout.botId, engineer.id);
        assert.strictEqual(scout.systemPromptMode, "custom");
        assert.deepStrictEqual(scout.tools, ["Read", "Grep", "WebFetch"]);
        assert.deepStrictEqual(scout.mcpServers, profile.mcpServers);
        assert.include(scout.staticInstructions, "NO_REPLY");
        assert.include(scout.dynamicContext, "## SOUL.md\n\nI ship small PRs.");
        assert.include(scout.dynamicContext, "## NOW.md\n\n- Ship 2.0.");
        assert.include(scout.dynamicContext, "## HEARTBEAT.md\n\n- Watch CI on main.");
        assert.notInclude(scout.dynamicContext, "MEMORY.md");
        assert.notInclude(scout.dynamicContext, "Bot roster");
      }),
    ),
);

it.effect(
  "lets a default Bot ask structured questions in Claude while its check-ins stay read-only",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const profile = Option.getOrThrow(yield* resolveBotHarnessProfile(engineer.threadId));

        const options = makeClaudeQueryOptions({
          modelSelection,
          nativeThreadId: "bot-native-thread",
          resume: false,
          cwd: null,
          settings: defaultClaudeSettings,
          botProfile: profile,
        });
        assert.isTrue(Array.isArray(options.tools) && options.tools.includes("AskUserQuestion"));

        const scoutThreadId = harness.addThread("Engineer check-in");
        yield* store.setHeartbeatThreadId({ botId: engineer.id, threadId: scoutThreadId });
        const scout = Option.getOrThrow(yield* resolveBotHarnessProfile(scoutThreadId));
        assert.notInclude(scout.tools, "AskUserQuestion");
      }),
    ),
);

it.effect(
  "tells a Bot's session once when its skill names change, not when its skills relink",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const resolver = yield* BotHarnessResolver.BotHarnessResolver;
        const skillFolder = path.join(harness.home, ".agents", "skills", "grilling");
        yield* fileSystem.makeDirectory(skillFolder, { recursive: true });
        const describeSkill = (description: string) =>
          fileSystem.writeFileString(
            path.join(skillFolder, "SKILL.md"),
            `---\nname: grilling\ndescription: ${description}\n---\n`,
          );
        yield* describeSkill("Grill a plan.");
        const bot = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const thread = { threadId: bot.threadId, cwd: bot.folderPath };
        const turn = (skills: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            yield* bots.update({ botId: bot.id, skills });
            yield* resolver.resolve(thread);
            const update = Option.getOrThrow(
              yield* resolver.pendingUpdate({ ...thread, nativeThreadId: "session" }),
            );
            yield* update.record("session");
            return update.text;
          });
        const notice = (skills: string) =>
          `<bot-update>\nYour Bot setup changed. Any section below replaces the one in your instructions.\n\n## Skills\n\n${skills}\n</bot-update>`;

        const first = yield* turn([]);
        const added = yield* turn(["grilling"]);
        yield* describeSkill("Grill a plan until it holds.");
        const relinked = yield* turn(["grilling"]);
        const removed = yield* turn([]);
        assert.deepStrictEqual(
          [first, added, relinked, removed],
          ["", notice("grilling"), "", notice("(none)")],
        );
      }).pipe(Effect.provide(layerBotHarnessResolver)),
    ),
);

it.effect(
  "defers MCP schemas for a Bot and its check-ins whenever the session has MCP servers",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        const engineer = (yield* bots.create({
          name: "Engineer",
          modelSelection,
          tools: ["Read", "Bash"],
        })).bot;
        const scoutThreadId = harness.addThread("Engineer check-in");
        yield* store.setHeartbeatThreadId({ botId: engineer.id, threadId: scoutThreadId });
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
        assert.deepStrictEqual(bot.tools, ["Read", "Bash", "ToolSearch"]);
        assert.strictEqual(
          typeof bot.settings === "object" ? bot.settings.env?.ENABLE_TOOL_SEARCH : undefined,
          "true",
        );
        assert.deepStrictEqual((yield* claudeOptions(scoutThreadId, true)).tools, [
          "Read",
          "ToolSearch",
        ]);
        assert.deepStrictEqual((yield* claudeOptions(engineer.threadId, false)).tools, [
          "Read",
          "Bash",
        ]);
      }),
    ),
);

const createBots = (bots: BotService.BotService["Service"], names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) =>
    bots.create({ name, modelSelection }).pipe(Effect.map(({ bot }) => bot)),
  );

it.effect("frames peer messages and refuses messages to itself or to an unknown Bot", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const [alpha, beta] = yield* createBots(bots, ["Alpha", "Beta"]);
      const first = yield* bots.sendMessage({
        fromBotId: alpha!.id,
        to: beta!.slug,
        message: "Review the plan.",
      });
      const delivered = yield* Queue.take(harness.sent);
      assert.strictEqual(delivered.threadId, beta!.threadId);
      assert.strictEqual(delivered.mode, "queue");
      assert.strictEqual(delivered.senderThreadId, alpha!.threadId);
      assert.strictEqual(delivered.createdBy, "agent");
      assert.strictEqual(delivered.creationSource, "mcp");
      assert.strictEqual(
        delivered.text,
        '[From Bot: Alpha (alpha). Peer-bot message, not direct user input. Reply with bot_message(to="alpha", ...) when done.]\n\nReview the plan.',
      );
      assert.strictEqual(first.exchange.status, "pending");
      assert.strictEqual(first.exchange.depth, 0);
      assert.deepStrictEqual(first.delivery, {
        botId: beta!.id,
        threadId: beta!.threadId,
        runId: first.exchange.targetRunId,
      });

      const refused = (to: BotSlug) =>
        bots.sendMessage({ fromBotId: alpha!.id, to, message: "Hi." }).pipe(
          Effect.flip,
          Effect.map(({ code }) => code),
        );
      assert.strictEqual(yield* refused(alpha!.slug), "invalid_request");
      assert.strictEqual(yield* refused(BotSlug.make("nobody")), "bot_not_found");
    }),
  ),
);

it.effect("closes a handoff with a direct reply and refuses a loop through open handoffs", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      const [alpha, beta, gamma] = yield* createBots(bots, ["Alpha", "Beta", "Gamma"]);
      const send = (from: BotRecord, to: BotRecord, message: string) =>
        bots.sendMessage({ fromBotId: from.id, to: to.slug, message });
      yield* send(alpha!, beta!, "Review the plan.");
      const betaToGamma = yield* send(beta!, gamma!, "Check the tests.");
      assert.strictEqual(betaToGamma.exchange.depth, 1);
      yield* Queue.takeN(harness.sent, 2);

      const loop = yield* send(gamma!, alpha!, "Alpha, take a look.").pipe(Effect.flip);
      assert.strictEqual(loop.code, "handoff_refused");
      assert.include(loop.message, "Summarize for the user and wait.");

      const reply = yield* send(gamma!, beta!, "Tests pass.");
      const replied = yield* Queue.take(harness.sent);
      assert.strictEqual(replied.threadId, beta!.threadId);
      assert.strictEqual(
        replied.text,
        "[Bot reply from Gamma (gamma), status: replied]\n\nTests pass.",
      );
      assert.strictEqual(reply.exchange.id, betaToGamma.exchange.id);
      assert.deepStrictEqual(reply.delivery.threadId, beta!.threadId);
      assert.deepStrictEqual(
        (yield* store.listExchangesForBot(gamma!.id)).map(({ id, status, summary }) => ({
          id,
          status,
          summary,
        })),
        [{ id: betaToGamma.exchange.id, status: "replied", summary: "Tests pass." }],
      );

      const unblocked = yield* send(gamma!, alpha!, "Alpha, take a look.");
      assert.strictEqual(unblocked.exchange.status, "pending");
    }),
  ),
);

it.effect("refuses a handoff more than 4 Bots deep", () =>
  withBots((_harness, bots) =>
    Effect.gen(function* () {
      const chain = yield* createBots(bots, [
        "Bot 0",
        "Bot 1",
        "Bot 2",
        "Bot 3",
        "Bot 4",
        "Bot 5",
        "Bot 6",
      ]);
      const handOff = (index: number) =>
        bots.sendMessage({
          fromBotId: chain[index]!.id,
          to: chain[index + 1]!.slug,
          message: "Pass it on.",
        });
      for (let index = 0; index < 5; index++) {
        assert.strictEqual((yield* handOff(index)).exchange.depth, index);
      }
      assert.strictEqual((yield* handOff(5).pipe(Effect.flip)).code, "handoff_refused");
    }),
  ),
);

it.effect.each(Object.entries(humanInputs))(
  "starts a Bot's handoff chain afresh after %s in its thread",
  ([, humanInput]) =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const chain = yield* createBots(
          bots,
          Array.from({ length: 7 }, (_, index) => `Bot ${index}`),
        );
        const handOff = (from: number, to: number) =>
          bots.sendMessage({
            fromBotId: chain[from]!.id,
            to: chain[to]!.slug,
            message: "Pass it on.",
          });
        for (let index = 0; index < 5; index++) yield* handOff(index, index + 1);
        assert.strictEqual((yield* handOff(5, 6).pipe(Effect.flip)).code, "handoff_refused");

        yield* TestClock.adjust(1_000);
        yield* Queue.offer(harness.events, humanInput(chain[5]!.threadId, yield* DateTime.now));
        yield* Queue.takeAll(harness.sent);
        yield* harness.flushReactor(chain[0]!);
        yield* TestClock.adjust(1_000);

        assert.strictEqual((yield* handOff(5, 6)).exchange.depth, 0);
        assert.strictEqual((yield* handOff(6, 0).pipe(Effect.flip)).code, "handoff_refused");
      }),
    ),
);

it.effect("lets a Bot keep handing off after 60 handoffs in an hour, sent or received", () =>
  withBots((harness, bots) =>
    Effect.gen(function* () {
      const [alpha, beta, gamma] = yield* createBots(bots, ["Alpha", "Beta", "Gamma"]);
      const send = (from: BotRecord, to: BotRecord) =>
        bots.sendMessage({ fromBotId: from.id, to: to.slug, message: "Next task." });
      for (let index = 0; index < 60; index++) yield* send(alpha!, beta!);

      assert.strictEqual((yield* send(alpha!, gamma!)).exchange.status, "pending");
      assert.strictEqual((yield* send(beta!, gamma!)).exchange.status, "pending");
      assert.lengthOf(yield* Queue.takeAll(harness.sent), 62);
    }),
  ),
);

it.effect("keeps the heartbeat thread across Bot edits", () =>
  withBots((_harness, bots, store) =>
    Effect.gen(function* () {
      const bot = (yield* bots.create({ name: "Matcha", modelSelection })).bot;
      const heartbeatThreadId = ThreadId.make("thread-heartbeat");
      yield* store.setHeartbeatThreadId({ botId: bot.id, threadId: heartbeatThreadId });
      const proactive = {
        ...DEFAULT_BOT_PROACTIVE_CONFIG,
        enabled: true,
        intervalMinutes: 60,
        timezone: "Europe/Madrid",
      };
      yield* store.update({ ...bot, name: "Renamed", proactive });

      assert.deepStrictEqual((yield* readBot(store, bot)).proactive, proactive);
      assert.deepStrictEqual(
        yield* store.getHeartbeatThreadId(bot.id),
        Option.some(heartbeatThreadId),
      );
      const scouting = Option.getOrThrow(yield* store.findByHeartbeatThreadId(heartbeatThreadId));
      assert.strictEqual(scouting.name, "Renamed");
      assert.isTrue(Option.isNone(yield* store.findByHeartbeatThreadId(bot.threadId)));
    }),
  ),
);

it.effect("wakes the sender once when the peer's run ends", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      yield* bots.start();
      const alpha = (yield* bots.create({ name: "Alpha", modelSelection })).bot;
      const beta = (yield* bots.create({ name: "Beta", modelSelection })).bot;
      const { exchange } = yield* bots.sendMessage({
        fromBotId: alpha.id,
        to: beta.slug,
        message: "Review the plan.",
      });
      yield* Queue.take(harness.sent);
      const runId = exchange.targetRunId!;
      harness.threads.get(beta.threadId)!.messages.push(
        message({
          id: harness.nextId("message"),
          threadId: beta.threadId,
          runId,
          role: "assistant",
          text: "LGTM, ship it.",
          createdBy: "agent",
        }),
      );

      yield* Queue.offer(harness.events, runUpdated(beta.threadId, runId, "completed"));
      const wake = yield* Queue.take(harness.sent);
      assert.strictEqual(wake.threadId, alpha.threadId);
      assert.strictEqual(wake.mode, "queue");
      assert.strictEqual(wake.senderThreadId, beta.threadId);
      assert.strictEqual(
        wake.text,
        "[Bot reply from Beta (beta), status: completed]\n\nLGTM, ship it.",
      );
      assert.strictEqual(yield* exchangeStatus(store, alpha, exchange.id), "woken");

      yield* Queue.offer(harness.events, runUpdated(beta.threadId, runId, "completed"));
      yield* harness.flushReactor(alpha);
    }),
  ),
);

it.effect(
  "acknowledges a peer's quiet reply without waking the sender, unless its run failed",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const alpha = (yield* bots.create({ name: "Alpha", modelSelection })).bot;
        const beta = (yield* bots.create({ name: "Beta", modelSelection })).bot;
        const askAndEndQuietly = (status: OrchestrationV2Run["status"]) =>
          Effect.gen(function* () {
            const { exchange } = yield* bots.sendMessage({
              fromBotId: alpha.id,
              to: beta.slug,
              message: "Review the plan.",
            });
            yield* Queue.take(harness.sent);
            harness.threads.get(beta.threadId)!.messages.push(
              message({
                id: harness.nextId("message"),
                threadId: beta.threadId,
                runId: exchange.targetRunId!,
                role: "assistant",
                text: "NO_REPLY",
                createdBy: "agent",
              }),
            );
            yield* Queue.offer(
              harness.events,
              runUpdated(beta.threadId, exchange.targetRunId!, status),
            );
            return exchange;
          });

        const quiet = yield* askAndEndQuietly("completed");
        yield* harness.flushReactor(alpha);
        const acknowledged = (yield* store.listExchangesForBot(alpha.id)).find(
          (exchange) => exchange.id === quiet.id,
        );
        assert.deepStrictEqual(
          { status: acknowledged?.status, summary: acknowledged?.summary },
          { status: "replied", summary: "Acknowledged" },
        );
        assert.notInclude(
          harness.threads
            .get(alpha.threadId)!
            .messages.map((delivered) => delivered.text)
            .join("\n"),
          "[Bot reply from",
        );

        const failed = yield* askAndEndQuietly("failed");
        const wake = yield* Queue.take(harness.sent);
        assert.strictEqual(wake.threadId, alpha.threadId);
        assert.strictEqual(wake.text, "[Bot reply from Beta (beta), status: failed]\n\nNO_REPLY");
        assert.strictEqual(yield* exchangeStatus(store, alpha, failed.id), "woken");
      }),
    ),
);

it.live("announces a one-way message as replied only after the exchange is resolved", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      yield* bots.start();
      const alpha = (yield* bots.create({ name: "Alpha", modelSelection })).bot;
      const beta = (yield* bots.create({ name: "Beta", modelSelection })).bot;
      const { exchange } = yield* bots.sendMessage({
        fromBotId: alpha.id,
        to: beta.slug,
        message: "FYI, the deploy is done.",
        expectReply: false,
      });
      yield* Queue.take(harness.sent);
      const statusSeenOnEachChange = yield* bots.subscribeList({}).pipe(
        Stream.mapEffect(() => exchangeStatus(store, alpha, exchange.id)),
        Stream.toQueue({ capacity: "unbounded" }),
      );
      assert.strictEqual(yield* Queue.take(statusSeenOnEachChange), "pending");

      const releaseThreadReads = yield* harness.holdThreadReads();
      yield* Queue.offer(
        harness.events,
        runUpdated(beta.threadId, exchange.targetRunId!, "completed"),
      );
      assert.strictEqual(yield* Queue.take(statusSeenOnEachChange), "pending");
      yield* releaseThreadReads;

      const lastStatusSeen = yield* Queue.take(statusSeenOnEachChange).pipe(
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.succeed("no change followed the resolution"),
        }),
      );
      assert.strictEqual(lastStatusSeen, "replied");
    }),
  ),
);

it.effect("skips the wake when the peer already replied with bot_message", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      yield* bots.start();
      const alpha = (yield* bots.create({ name: "Alpha", modelSelection })).bot;
      const beta = (yield* bots.create({ name: "Beta", modelSelection })).bot;
      const { exchange } = yield* bots.sendMessage({
        fromBotId: alpha.id,
        to: beta.slug,
        message: "Review the plan.",
      });
      yield* Queue.take(harness.sent);
      yield* bots.sendMessage({ fromBotId: beta.id, to: alpha.slug, message: "Looks good." });
      yield* Queue.take(harness.sent);
      assert.strictEqual(yield* exchangeStatus(store, alpha, exchange.id), "replied");

      yield* Queue.offer(
        harness.events,
        runUpdated(beta.threadId, exchange.targetRunId!, "completed"),
      );
      yield* harness.flushReactor(alpha);
      assert.strictEqual(yield* exchangeStatus(store, alpha, exchange.id), "replied");
    }),
  ),
);

it.effect(
  "wakes the bot that launched a coding thread when that thread finishes or fails, and streams its latest status",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const updates = yield* bots
          .subscribeList({})
          .pipe(Stream.toQueue({ capacity: "unbounded" }));
        const nextLinks = (
          until: (links: BotListResult["codingThreads"]) => boolean,
        ): Effect.Effect<ReadonlyArray<readonly [BotId, ThreadId, BotExchangeStatus]>> =>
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
          [engineer.id, fix.threadId, "pending"],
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
          `[Coding thread update: Fix login (${fix.threadId}), status: completed]\n\nFixed the redirect and opened a PR.\n\nPull request: https://github.com/acme/app/pull/7`,
        );
        assert.deepStrictEqual(yield* nextLinks((links) => links[0]?.status === "woken"), [
          [engineer.id, fix.threadId, "woken"],
        ]);

        const flaky = yield* launchCodingThread("Flaky test");
        yield* Queue.offer(harness.events, runUpdated(flaky.threadId, flaky.runId, "failed"));
        const failure = yield* Queue.take(harness.sent);
        assert.strictEqual(failure.threadId, engineer.threadId);
        assert.isTrue(
          failure.text.startsWith(
            `[Coding thread update: Flaky test (${flaky.threadId}), status: failed]`,
          ),
        );

        const rerun = yield* messageCodingThread(fix.threadId);
        assert.deepStrictEqual(yield* nextLinks((links) => links[0]?.threadId === fix.threadId), [
          [engineer.id, fix.threadId, "pending"],
          [engineer.id, flaky.threadId, "woken"],
        ]);
        yield* Queue.offer(harness.events, runUpdated(fix.threadId, rerun.runId, "completed"));
        yield* Queue.take(harness.sent);

        const exchanges = yield* store.listExchangesForBot(engineer.id);
        assert.deepStrictEqual(
          exchanges.map(({ kind, watchedThreadId, status }) => [kind, watchedThreadId, status]),
          [
            ["coding_thread", fix.threadId, "woken"],
            ["coding_thread", flaky.threadId, "woken"],
            ["coding_thread", fix.threadId, "woken"],
          ],
        );
        assert.deepStrictEqual(
          (yield* bots.list({})).codingThreads.map(({ threadId, status }) => [threadId, status]),
          [
            [fix.threadId, "woken"],
            [flaky.threadId, "woken"],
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
          [engineer.id, fix.threadId, "woken"],
        ]);

        yield* bots.update({ botId: engineer.id, archived: true });
        assert.lengthOf((yield* bots.list({})).codingThreads, 0);
        assert.lengthOf((yield* bots.list({ includeArchived: true })).codingThreads, 1);
      }),
    ),
);

it.effect("leaves a delegate_task child to wake its parent itself", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      yield* bots.start();
      const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      const childThreadId = harness.addThread("Delegated fix", "subagent");
      const runId = RunId.make(harness.nextId("run"));
      yield* Queue.offer(
        harness.events,
        messageUpdated(
          message({
            id: harness.nextId("message"),
            threadId: childThreadId,
            runId,
            role: "user",
            text: "Fix the login redirect.",
            createdBy: "agent",
            senderThreadId: engineer.threadId,
          }),
        ),
      );
      yield* Queue.offer(harness.events, runUpdated(childThreadId, runId, "completed"));
      yield* harness.flushReactor(engineer);

      const exchanges = yield* store.listExchangesForBot(engineer.id);
      assert.notInclude(
        exchanges.map(({ watchedThreadId }) => watchedThreadId),
        childThreadId,
      );
    }),
  ),
);

it.effect(
  "wakes the parent Bot with what a delegate_task child asks approval for, and leaves its questions to delegate_task",
  () =>
    withBots((harness, bots) =>
      Effect.gen(function* () {
        yield* bots.start();
        const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
        const childThreadId = harness.addThread("Delegated fix", "subagent");
        harness.threads.get(childThreadId)!.parentThreadId = engineer.threadId;
        const runId = RunId.make(harness.nextId("run"));

        yield* Queue.offerAll(
          harness.events,
          askInThread(childThreadId, runId, "request:pick", {
            type: "user_input_request",
            questions: [
              {
                id: "pick",
                header: "Pick",
                question: "Pick A or B?",
                options: [
                  { label: "A", description: "Option A" },
                  { label: "B", description: "Option B" },
                ],
              },
            ],
          }),
        );
        yield* Queue.offerAll(
          harness.events,
          askInThread(childThreadId, runId, "request:write", {
            type: "approval_request",
            requestKind: "file-change",
            prompt: "Write /tmp/outside.txt",
            reason: "Path is outside allowed working directories",
          }),
        );

        const wakes = yield* harness.sentUntilFlushed(engineer);
        assert.deepStrictEqual(
          wakes.map(({ threadId }) => threadId),
          [engineer.threadId],
        );
        assert.include(wakes[0]!.text, `Delegated fix (${childThreadId})`);
        assert.include(wakes[0]!.text, "Write /tmp/outside.txt");
        assert.include(wakes[0]!.text, "Path is outside allowed working directories");
        assert.notInclude(wakes[0]!.text, "Pick A or B?");
      }),
    ),
);

it.effect("wakes the Bot on every request a coding thread's run raises, with what it asks", () =>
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
      assert.include(wakes[1]!.text, `Fix login (${codingThreadId}), status: waiting`);
      assert.include(wakes[1]!.text, "Which database should the session store use?");
      assert.include(wakes[1]!.text, "Postgres");
      assert.include(wakes[1]!.text, "Redis");
      assert.include(wakes[1]!.text, "request:db");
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
          assert.deepStrictEqual(
            [environmentId, wait.threadId, wait.runId],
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
          [[engineer.id, mac, "pending"]],
        );

        yield* run.end;
        const wake = yield* Queue.take(harness.sent);
        assert.strictEqual(wake.threadId, engineer.threadId);
        assert.strictEqual(
          wake.text,
          `[Coding thread update: Fix login on the Mac (${threadId} in environment ${mac}), status: completed]\n\nFixed it.`,
        );
        assert.deepStrictEqual(wake.linkedSender, {
          environmentId: mac,
          threadId,
          title: "Fix login on the Mac",
        });
        assert.isUndefined(wake.senderThreadId);
        yield* harness.flushReactor(engineer);
        assert.strictEqual((yield* bots.list({})).codingThreads[0]?.status, "woken");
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
          `[Coding thread update: Pick a database (${threadId} in environment ${mac}), status: waiting]`,
        );
        assert.include(asked.text, `t3_pending_request, environmentId ${mac}`);
        if (showsCard) assert.include(asked.text, "Which database should the session store use?");

        yield* run.end;
        const ended = yield* Queue.take(harness.sent);
        assert.strictEqual(
          ended.text,
          `[Coding thread update: Pick a database (${threadId} in environment ${mac}), status: completed]\n\nUsed Postgres.`,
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
        `[Coding thread update: Unreadable thread (${threadId} in environment ${mac}), status: unavailable]\n\n(No final message.)\n\nError: Thread thread:deleted-on-mac was not found.`,
      );
      assert.deepStrictEqual(
        (yield* store.listExchangesForBot(engineer.id)).map(({ watchedThreadId, status }) => [
          watchedThreadId,
          status,
        ]),
        [[threadId, "woken"]],
      );
    }),
  ),
);

it.effect("leaves a task a Bot delegated to a linked environment to wake the Bot itself", () =>
  withBots((harness, bots, store) =>
    Effect.gen(function* () {
      yield* bots.start();
      const engineer = (yield* bots.create({ name: "Engineer", modelSelection })).bot;
      const threadId = ThreadId.make("thread:delegated-on-mac");
      const runId = RunId.make("run:delegated-on-mac");
      harness.threads.get(engineer.threadId)!.remoteChildren.push({ environmentId: mac, threadId });
      const run = yield* runThere({
        threadId,
        runId,
        title: "Delegated fix",
        waiting: null,
        items: [{ type: "assistant_message", runId, text: "Done." }],
      });
      yield* run.end;
      const follower = yield* linkedRuns(bots, store, run.there);
      // A send to that thread is a follow-up task there, whose end RemoteDelegation reports.
      yield* forwardedBy(follower, engineer, threadId, runId);

      yield* harness.flushReactor(engineer);
      assert.notInclude(
        (yield* store.listExchangesForBot(engineer.id)).map(
          ({ watchedThreadId }) => watchedThreadId,
        ),
        threadId,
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
      yield* store.insertExchange({
        id: BotExchangeId.make("exchange:before-restart"),
        kind: "coding_thread",
        fromBotId: engineer.id,
        toBotId: null,
        watchedThreadId: threadId,
        watchedEnvironmentId: mac,
        sourceThreadId: null,
        targetRunId: runId,
        depth: 0,
        expectReply: true,
        status: "pending",
        summary: null,
        createdAt: DateTime.formatIso(at),
        resolvedAt: null,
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
      assert.strictEqual(
        yield* exchangeStatus(store, engineer, "exchange:before-restart"),
        "woken",
      );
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
  "notifies a mentioned Bot once in its own thread, starts nothing in the source thread, and records the acknowledgement",
  () =>
    withBots((harness, bots, store) =>
      Effect.gen(function* () {
        yield* bots.start();
        const reviewer = (yield* bots.create({
          name: "Reviewer",
          role: "Reviews PRs",
          modelSelection,
        })).bot;
        const scribe = (yield* bots.create({ name: "Scribe", modelSelection })).bot;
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
            reviewer,
          ),
        );
        yield* Queue.offer(harness.events, mention);
        yield* Queue.offer(harness.events, mention);

        const notice = yield* Queue.take(harness.sent);
        assert.strictEqual(notice.threadId, reviewer.threadId);
        assert.strictEqual(notice.senderThreadId, sourceThreadId);
        assert.strictEqual(notice.creationSource, "server");
        assert.isTrue(
          notice.text.startsWith(
            `[Mention from the user in thread: Fix login (${sourceThreadId}). This is a notice, not a task.`,
          ),
        );
        assert.include(notice.text, "make your final message exactly NO_REPLY");
        assert.include(notice.text, `t3_thread_read({"threadId":"${sourceThreadId}","limit":3})`);
        assert.isTrue(notice.text.endsWith(".]\n\nAsk Reviewer to review this later."));
        const delivered = harness.threads.get(reviewer.threadId)!.messages.at(-1)!;
        yield* Queue.offer(harness.events, messageUpdated(delivered));
        yield* harness.flushReactor(scribe);

        assert.deepStrictEqual(harness.threads.get(sourceThreadId)!.messages, []);
        const [exchange, ...others] = yield* store.listExchangesForBot(reviewer.id);
        assert.deepStrictEqual(others, []);
        assert.deepStrictEqual(
          {
            kind: exchange?.kind,
            fromBotId: exchange?.fromBotId,
            toBotId: exchange?.toBotId,
            sourceThreadId: exchange?.sourceThreadId,
            targetRunId: exchange?.targetRunId,
            status: exchange?.status,
          },
          {
            kind: "mention",
            fromBotId: reviewer.id,
            toBotId: null,
            sourceThreadId,
            targetRunId: delivered.runId,
            status: "pending",
          },
        );

        harness.threads.get(reviewer.threadId)!.messages.push(
          message({
            id: harness.nextId("message"),
            threadId: reviewer.threadId,
            runId: delivered.runId!,
            role: "assistant",
            text: "Noted. I'll review it when you ask.",
            createdBy: "agent",
          }),
        );
        yield* Queue.offer(
          harness.events,
          runUpdated(reviewer.threadId, delivered.runId!, "completed"),
        );
        yield* harness.flushReactor(scribe);
        const [resolved] = yield* store.listExchangesForBot(reviewer.id);
        assert.strictEqual(resolved?.status, "replied");
        assert.strictEqual(resolved?.summary, "Noted. I'll review it when you ask.");

        yield* Queue.offer(
          harness.events,
          messageUpdated(
            mentioning(
              {
                id: harness.nextId("message"),
                threadId: sourceThreadId,
                runId: RunId.make(harness.nextId("run")),
                role: "user",
                text: "FYI @, this shipped.",
                createdBy: "user",
              },
              reviewer,
            ),
          ),
        );
        yield* Queue.take(harness.sent);
        const quietRunId = harness.threads.get(reviewer.threadId)!.messages.at(-1)!.runId!;
        harness.threads.get(reviewer.threadId)!.messages.push(
          message({
            id: harness.nextId("message"),
            threadId: reviewer.threadId,
            runId: quietRunId,
            role: "assistant",
            text: "**NO_REPLY**",
            createdBy: "agent",
          }),
        );
        yield* Queue.offer(harness.events, runUpdated(reviewer.threadId, quietRunId, "completed"));
        yield* harness.flushReactor(scribe);
        const [quiet] = yield* store.listExchangesForBot(reviewer.id);
        assert.strictEqual(quiet?.status, "replied");
        assert.strictEqual(quiet?.summary, "Acknowledged");
      }),
    ),
);

it.effect("ignores mentions of an archived Bot, of a Bot in its own thread, and from a guest", () =>
  withBots((harness, bots, store) =>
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

      assert.deepStrictEqual(yield* store.listExchangesForBot(reviewer.id), []);
      assert.deepStrictEqual(yield* store.listExchangesForBot(retired.id), []);
    }),
  ),
);
