import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CARD_QUESTION_ID,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestratorMcpAskUserInput,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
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
      capabilities: CodexProviderCapabilitiesV2,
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

const respond = (requestId: RuntimeRequestId, answer: string, n = 1) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make(`answer-card:${n}`),
      threadId,
      requestId,
      answers: { [CARD_QUESTION_ID]: answer },
    });
  });

/** Lets a held call record its card and reach its first wait. */
const settle = TestClock.adjust(Duration.millis(1));

it.effect("a blocking card returns the action and values the user submits, Other as a list", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, { ...form, blocking: true }).pipe(Effect.forkChild);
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
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a card of buttons takes the user's own words as the answer, waiting or not", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const held = yield* service
      .askUser(scope, { ...mergeCard, blocking: true, clientRequestId: "held" })
      .pipe(Effect.forkChild);
    yield* settle;
    yield* respond((yield* cardRequest)!.id, "Wait for the e2e run", 1);
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(held), {
      status: "answered",
      reply: "Wait for the e2e run",
    });

    yield* service.askUser(scope, { ...mergeCard, clientRequestId: "later" });
    const { runtimeRequests } = yield* orchestrator.getThreadRecords(threadId, ["runtimeRequests"]);
    const later = runtimeRequests.find(
      (request) => request.kind === "card" && request.status === "pending",
    )!;
    yield* respond(later.id, "Merge after lunch", 2);
    const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
    const wake = messages.find((message) => message.notification !== undefined);
    assert.include(wake!.text, "in their own words: Merge after lunch");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("hiding a card answers a waiting call with hidden and closes the card", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, { ...form, blocking: true }).pipe(Effect.forkChild);
    yield* settle;
    const request = (yield* cardRequest)!;
    yield* orchestrator.dispatch({
      type: "runtime-request.dismiss",
      commandId: CommandId.make("hide-card"),
      threadId,
      requestId: request.id,
    });
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepEqual(yield* Fiber.join(call), { status: "hidden" });
    assert.equal((yield* cardRequest)?.status, "dismissed");
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(shell?.pendingRequests, []);
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a card outlives its hold, and its later answer wakes the agent once", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const call = yield* service.askUser(scope, { ...form, blocking: true }).pipe(Effect.forkChild);
    yield* TestClock.adjust(Duration.minutes(10));
    assert.deepEqual(yield* Fiber.join(call), { status: "pending" });
    const request = (yield* cardRequest)!;
    assert.equal(request.status, "pending");
    assert.deepEqual(request.responseCapability, { type: "message" });

    yield* respond(request.id, "Navani");
    const again = yield* respond(request.id, "Shallan", 2).pipe(Effect.flip);
    assert.instanceOf(again, Orchestrator.OrchestratorDispatchError);
    const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
    const wakes = messages.filter((message) => message.notification !== undefined);
    assert.lengthOf(wakes, 1);
    assert.include(wakes[0]!.text, "Navani");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("interrupting the run that asked leaves its card open and answerable", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* (yield* mcpService).askUser(scope, form);
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt-run"),
      threadId,
      runId,
    });
    const shell = yield* orchestrator.getThreadShell(threadId);
    assert.deepEqual(
      shell?.pendingRequests.map(({ kind, blocking }) => ({ kind, blocking })),
      [{ kind: "card", blocking: false }],
    );
    const request = (yield* cardRequest)!;
    yield* respond(request.id, "Navani");
    assert.equal((yield* cardRequest)?.status, "resolved");
  }).pipe(Effect.provide(orchestration)),
);

it.effect("a newer card on the same topic withdraws the pending one, and both askers hear it", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    const first = yield* service
      .askUser(scope, { ...mergeCard, blocking: true, clientRequestId: "merge-1" })
      .pipe(Effect.forkChild);
    yield* settle;
    const second = yield* service.askUser(scope, {
      ...mergeCard,
      title: "Merge #418 now that CI is green?",
      clientRequestId: "merge-2",
    });
    yield* TestClock.adjust(Duration.minutes(10));

    assert.deepEqual(yield* Fiber.join(first), { status: "replaced" });
    assert.deepEqual(second, { status: "pending", replaced: mergeCard.title });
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
  }).pipe(Effect.provide(orchestration)),
);

it.effect("rejects a blank answer or a missing required field", () =>
  Effect.gen(function* () {
    yield* seedRunningThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const service = yield* mcpService;
    yield* service.askUser(scope, { ...form, clientRequestId: "form" });
    yield* service.askUser(scope, { ...mergeCard, clientRequestId: "merge" });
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
