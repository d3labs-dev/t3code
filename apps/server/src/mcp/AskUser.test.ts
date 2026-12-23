import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { CARD_QUESTION_ID } from "@t3tools/contracts/cardQuestions";
import type { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestratorMcpAskUserInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const threadId = ThreadId.make("thread:ask-user");
const runId = RunId.make("run:ask-user");
const rootNode = NodeId.make("node:ask-user:root");
const sessionId = ProviderSessionId.make("session:ask-user");
const providerThreadId = ProviderThreadId.make("provider-thread:ask-user");
const attemptId = RunAttemptId.make("attempt:ask-user");
const now = DateTime.makeUnsafe("2026-11-30T10:00:00.000Z");
const scope: McpInvocationScope = {
  environmentId: "environment:ask-user" as McpInvocationScope["environmentId"],
  requestNamespace: "provider-session:ask-user",
  thread: { threadId, providerSessionId: sessionId, providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const form = {
  title: "Who joins the design review?",
  body: "The review is Thursday; pick everyone who should see the mockups first.",
  topic: "design-review",
  field: {
    type: "choice",
    name: "who",
    label: "Who",
    options: [{ label: "Navani" }, { label: "Shallan" }],
    multiple: true,
    required: true,
  },
  actions: [{ id: "send", label: "Send", primary: true }],
} satisfies OrchestratorMcpAskUserInput;
const mergeCard = {
  title: "Merge #418?",
  body: "CI is still running on #418.",
  topic: "merge-418",
  actions: [
    { id: "merge", label: "Merge", primary: true },
    { id: "wait", label: "Wait" },
  ],
} satisfies OrchestratorMcpAskUserInput;

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];
const database = SqlitePersistence.layerMemory;
const orchestration = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "ask-user" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

/** The MCP service over the real orchestrator: what an agent's `ask_user` call reaches. */
const mcpService = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
    Effect.provide(
      OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: (id, fields, filter) =>
                orchestrator.getThreadRecords(id, fields, filter),
              dispatch: (command) => orchestrator.dispatch(command),
            }),
            ServerSettings.layerTest(),
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ask-user-" }).pipe(
              Layer.provide(NodeServices.layer),
            ),
            Layer.mock(ProviderRegistry.ProviderRegistry)({}),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          ),
        ),
      ),
    ),
  );
});

/** A thread whose agent is mid-turn, so it can ask. */
const seedRunningThread = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-ask-user"),
    threadId,
    projectId: ProjectId.make("project:ask-user"),
    title: "Ask user",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* projections.apply({
    id: EventId.make("ask-user:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId: sessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make("ask-user:root-node"),
    type: "node.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: rootNode,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId: rootNode,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("ask-user:run"),
    type: "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: MessageId.make("message:ask-user"),
      rootNodeId: rootNode,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("ask-user:session"),
    type: "provider-session.attached",
    threadId,
    occurredAt: now,
    payload: {
      id: sessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("ask-user:attempt"),
    type: "run-attempt.created",
    threadId,
    occurredAt: now,
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: rootNode,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make("ask-user:turn"),
    type: "provider-turn.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: ProviderTurnId.make("provider-turn:ask-user"),
      providerThreadId,
      nodeId: rootNode,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
});

const cardRequest = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runtimeRequests } = yield* orchestrator.getThreadRecords(threadId, ["runtimeRequests"]);
  return runtimeRequests.find((request) => request.kind === "card");
});

const respond = (
  requestId: RuntimeRequestId,
  answer: string,
  n = 1,
  files: ReadonlyArray<ChatImageAttachment> = [],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`answer-card:${n}`),
      threadId,
      requestId,
      answers: { [CARD_QUESTION_ID]: answer },
      ...(files.length === 0 ? {} : { attachmentsByQuestionId: { [CARD_QUESTION_ID]: files } }),
    });
  });

const screenshot: ChatImageAttachment = {
  type: "image",
  id: "thread-ask-user-screenshot",
  name: "failing-build.png",
  mimeType: "image/png",
  sizeBytes: 2048,
};

/** Lets a held call record its card and reach its first wait. */
const settle = TestClock.adjust(Duration.millis(1));

it.effect("a card holds the run and answers it in the same run, Other as a list", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, form).pipe(Effect.forkChild);
    yield* settle;
    const request = (yield* cardRequest)!;
    assert.deepEqual(request.responseCapability, { type: "held" });
    yield* respond(request.id, "Kaladin");
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), {
      status: "answered",
      actionId: "send",
      values: { who: ["Kaladin"] },
    });
    const { runs, messages } = yield* orchestrator.getThreadRecords(threadId, ["runs", "messages"]);
    assert.deepEqual(
      runs.map(({ id, status }) => ({ id, status })),
      [{ id: runId, status: "running" }],
    );
    assert.deepEqual(messages, []);
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a card of buttons takes the user's own words as the answer", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, mergeCard).pipe(Effect.forkChild);
    yield* settle;
    yield* respond((yield* cardRequest)!.id, "Wait for the e2e run");
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), {
      status: "answered",
      reply: "Wait for the e2e run",
    });
  }).pipe(Effect.provide(orchestration)),
);

it.effect("dismissing a card answers the waiting call with dismissed and closes the card", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, form).pipe(Effect.forkChild);
    yield* settle;
    const request = (yield* cardRequest)!;
    yield* orchestrator.dispatch({
      type: "runtime-request.dismiss",
      commandId: CommandId.make("hide-card"),
      threadId,
      requestId: request.id,
    });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), { status: "dismissed" });
    assert.equal((yield* cardRequest)?.status, "dismissed");
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.pendingRequests, []);
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a card outlives the run that asked, and its later answer wakes the agent once", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
    yield* settle;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-run"),
      threadId,
      runId,
    });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), { status: "pending" });
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(
      shell?.pendingRequests.map(({ kind, blocking }) => ({ kind, blocking })),
      [{ kind: "card", blocking: false }],
    );

    const request = (yield* cardRequest)!;
    yield* respond(request.id, "Merge after lunch");
    const again = yield* respond(request.id, "Wait", 2).pipe(Effect.flip);
    assert.instanceOf(again, Orchestrator.OrchestratorDispatchError);
    const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
    const wakes = messages.filter((message) => message.notification !== undefined);
    assert.lengthOf(wakes, 1);
    assert.include(wakes[0]!.text, "in their own words: Merge after lunch");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a newer card on the same topic withdraws the pending one, and both askers hear it", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const first = yield* service
      .askUser(scope, { ...mergeCard, clientRequestId: "merge-1" })
      .pipe(Effect.forkChild);
    yield* settle;
    const second = yield* service
      .askUser(scope, {
        ...mergeCard,
        title: "Merge #418 now that CI is green?",
        clientRequestId: "merge-2",
      })
      .pipe(Effect.forkChild);
    yield* settle;
    yield* TestClock.adjust(Duration.seconds(1));

    assert.deepEqual(yield* Fiber.join(first), { status: "replaced" });
    const { runtimeRequests } = yield* orchestrator.getThreadRecords(threadId, ["runtimeRequests"]);
    const [older, newer] = runtimeRequests.filter((request) => request.kind === "card");
    assert.equal(older?.status, "cancelled");
    assert.isUndefined(older?.card);
    assert.equal(older?.replacedBy, newer?.id);
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(
      shell?.pendingRequests.map(({ id }) => id),
      [newer?.id],
    );

    yield* respond(newer!.id, "merge");
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(second), {
      status: "answered",
      actionId: "merge",
      values: {},
      replaced: mergeCard.title,
    });
  }).pipe(Effect.provide(orchestration)),
);

it.effect("rejects a blank answer or a missing required field", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    yield* service.askUser(scope, { ...form, clientRequestId: "form" }).pipe(Effect.forkChild);
    yield* settle;
    yield* service
      .askUser(scope, { ...mergeCard, clientRequestId: "merge" })
      .pipe(Effect.forkChild);
    yield* settle;
    yield* TestClock.adjust(Duration.seconds(1));
    const { runtimeRequests } = yield* orchestrator.getThreadRecords(threadId, ["runtimeRequests"]);
    const [formRequest, mergeRequest] = runtimeRequests.filter(
      (request) => request.kind === "card",
    );
    const noOne = yield* respond(formRequest!.id, " ", 1).pipe(Effect.flip);
    const blank = yield* respond(mergeRequest!.id, " ", 2).pipe(Effect.flip);
    assert.instanceOf(noOne, Orchestrator.OrchestratorDispatchError);
    assert.instanceOf(blank, Orchestrator.OrchestratorDispatchError);
    const after = yield* orchestrator.getThreadRecords(threadId, ["runtimeRequests"]);
    assert.deepEqual(
      after.runtimeRequests.map(({ status }) => status),
      ["pending", "pending"],
    );
  }).pipe(Effect.provide(orchestration)),
);

it.effect(
  "a wake sent while a card waits queues behind the run, and the call gets the answer",
  () =>
    Effect.gen(function* () {
      yield* seedRunningThread;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
      yield* settle;
      const wakeMessageId = MessageId.make("message:wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wake"),
        threadId,
        messageId: wakeMessageId,
        text: "The coding thread you linked finished.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      const runs = orchestrator
        .getThreadRecords(threadId, ["runs"])
        .pipe(
          Effect.map(({ runs }) =>
            runs.map(({ id, status, userMessageId }) => ({ id, status, userMessageId })),
          ),
        );
      const [asking, wake] = yield* runs;
      assert.deepEqual(asking, {
        id: runId,
        status: "running",
        userMessageId: MessageId.make("message:ask-user"),
      });
      assert.deepEqual(
        { status: wake?.status, userMessageId: wake?.userMessageId },
        {
          status: "queued",
          userMessageId: wakeMessageId,
        },
      );

      yield* respond((yield* cardRequest)!.id, "merge");
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(yield* Fiber.join(call), {
        status: "answered",
        actionId: "merge",
        values: {},
      });
      assert.deepEqual(yield* runs, [asking, wake]);
    }).pipe(Effect.provide(orchestration)),
);

it.effect("an answer given before the waiting call sees its run end reaches the agent once", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
    yield* settle;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-run"),
      threadId,
      runId,
    });
    yield* respond((yield* cardRequest)!.id, "Merge after lunch");
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.join(call);

    const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
    const wakes = messages.filter((message) => message.notification !== undefined);
    assert.lengthOf(wakes, 1);
    assert.include(wakes[0]!.text, "in their own words: Merge after lunch");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("archiving the thread closes a waiting card, and the call does not hear dismissed", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
    yield* settle;
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive-thread"),
      threadId,
    });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), { status: "pending" });

    const { turnItems } = yield* orchestrator.getThreadRecords(threadId, ["turnItems"]);
    const card = turnItems.find((item) => item.type === "card_request");
    assert.equal(card?.status, "cancelled");
    assert.equal((yield* cardRequest)?.status, "cancelled");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a screenshot pasted into the answer reaches the waiting agent as a path", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
    yield* settle;
    yield* respond((yield* cardRequest)!.id, "Wait, CI broke", 1, [screenshot]);
    yield* TestClock.adjust(Duration.seconds(1));
    const result = yield* Fiber.join(call);
    assert.deepInclude(result, { status: "answered", reply: "Wait, CI broke" });
    const attachments = "attachments" in result ? result.attachments : [];
    assert.deepEqual(
      attachments?.map(({ type, name, mimeType }) => ({ type, name, mimeType })),
      [{ type: "image", name: "failing-build.png", mimeType: "image/png" }],
    );
    assert.isTrue(attachments?.[0]?.path.endsWith("/thread-ask-user-screenshot.png"));
  }).pipe(Effect.provide(orchestration)),
);

it.effect(
  "files alone answer a card, and a late answer brings them to the agent as a message",
  () =>
    Effect.gen(function* () {
      yield* seedRunningThread;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const call = yield* (yield* mcpService).askUser(scope, mergeCard).pipe(Effect.forkChild);
      yield* settle;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-run"),
        threadId,
        runId,
      });
      yield* TestClock.adjust(Duration.seconds(1));
      assert.deepEqual(yield* Fiber.join(call), { status: "pending" });

      yield* respond((yield* cardRequest)!.id, "", 1, [screenshot]);
      assert.deepEqual((yield* cardRequest)?.card, { attachments: [screenshot] });
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      const wake = messages.find((message) => message.notification !== undefined);
      assert.include(wake?.text, "with the attached files");
      assert.deepEqual(wake?.attachments, [screenshot]);
    }).pipe(Effect.provide(orchestration)),
);
