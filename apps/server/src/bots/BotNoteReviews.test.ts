import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { NoteEdit } from "@t3tools/contracts/bot";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { primaryBot } from "./Bot.testFixtures.ts";
import * as BotNoteReviews from "./BotNoteReviews.ts";
import * as BotStore from "./BotStore.ts";

const provider = (
  driver: string,
  model: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});
const claude = provider("claudeAgent", "claude-sonnet-5-6");
const antigravity = provider("antigravity", "gemini-4-neon");
const codex = provider("codex", "gpt-6-luna");

const START_MS = Date.parse("2026-01-01T00:00:00.000Z");
const at = (minutes: number) => DateTime.makeUnsafe(START_MS + minutes * 60_000);

type Sender = Partial<
  Pick<
    OrchestrationV2ConversationMessage,
    "id" | "createdBy" | "senderThreadId" | "scheduledTaskId"
  >
>;

let eventCount = 0;

/** The Bot thread's turn begun in the given minute, by the user unless `sender` says otherwise. */
const turn = (minute: number, status: OrchestrationV2Run["status"], sender: Sender = {}) => {
  const { threadId, modelSelection } = primaryBot;
  const runId = RunId.make(`run:${minute}`);
  const message: OrchestrationV2ConversationMessage = {
    id: MessageId.make(`message:${minute}`),
    createdBy: "user",
    creationSource: "web",
    threadId,
    runId,
    nodeId: null,
    role: "user",
    text: `Message ${minute}`,
    attachments: [],
    streaming: false,
    createdAt: at(minute),
    updatedAt: at(minute),
    ...sender,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: minute,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: message.id,
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at(minute),
    startedAt: at(minute),
    completedAt: status === "completed" ? at(minute) : null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const event = () => ({
    id: EventId.make(`event:${++eventCount}`),
    threadId,
    occurredAt: at(minute),
  });
  return [
    { ...event(), type: "message.updated", payload: message },
    { ...event(), type: "run.updated", runId, payload: run },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
};

const threadCreated: OrchestrationV2DomainEvent = {
  id: EventId.make("thread"),
  type: "thread.created",
  threadId: primaryBot.threadId,
  occurredAt: at(0),
  payload: {
    id: primaryBot.threadId,
    projectId: ProjectId.make("bots"),
    title: primaryBot.name,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: primaryBot.modelSelection.instanceId,
    modelSelection: primaryBot.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: primaryBot.threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: at(0),
    deletedAt: null,
  },
};

it.effect("checks after 10 turns the user started, across a restart", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* BotStore.BotStore;
    yield* store.insert(primaryBot, undefined, { soul: "", now: "- Ship the beta.", memory: "" });
    yield* sink.write({ events: [threadCreated] });
    const counts = yield* Queue.unbounded<number>();
    const ended = yield* Queue.unbounded<void>();
    let whileModelWorks: ReadonlyArray<OrchestrationV2DomainEvent> = [];
    const prompts: Array<string> = [];
    const runner: TextGenerationOperations.Runner = (request) =>
      Effect.sync(() => prompts.push(request.prompt)).pipe(
        Effect.andThen(Effect.suspend(() => sink.write({ events: whileModelWorks }))),
        Effect.orDie,
        Effect.andThen(TextGenerationOperations.decodeJsonReply(request, "Test", '{"edits":[]}')),
      );
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "BotNoteReviews.review") Queue.offerUnsafe(ended, undefined);
        };
        return span;
      },
    });

    /** Runs the checks on their own, as one server start does, while `turns` arrive. */
    const serve = <A, E, R>(turns: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        yield* (yield* BotNoteReviews.make).start();
        yield* Effect.yieldNow;
        return yield* turns;
      }).pipe(
        Effect.scoped,
        Effect.provideService(BotStore.BotStore, {
          ...store,
          countNoteTurns: (botId) =>
            store.countNoteTurns(botId).pipe(Effect.tap((count) => Queue.offer(counts, count))),
        }),
        Effect.provideService(
          TextGeneration.TextGeneration,
          TextGenerationOperations.fromRunner("Test", runner),
        ),
        Effect.withTracer(tracer),
      );
    /** The user's turns counted since the last check, once the turn that began at `minute` ended. */
    const endTurn = Effect.fnUntraced(function* (minute: number, sender?: Sender) {
      yield* TestClock.setTime(DateTime.toEpochMillis(at(minute)) + 1);
      yield* sink.write({ events: turn(minute, "completed", sender) });
      return yield* Queue.take(counts);
    });
    const reviews = store.listNoteReviews(primaryBot.id);
    const peer: Sender = { createdBy: "agent", senderThreadId: ThreadId.make("peer") };

    yield* serve(
      Effect.gen(function* () {
        for (let minute = 1; minute <= 9; minute += 1) yield* endTurn(minute);
        assert.strictEqual(yield* endTurn(10, peer), 9);
        assert.strictEqual(
          yield* endTurn(11, { scheduledTaskId: ScheduledTaskId.make("daily") }),
          9,
        );
      }),
    );
    assert.lengthOf(prompts, 0);

    yield* serve(
      Effect.gen(function* () {
        // The Bot starts another turn before the model answers, so this check saves nothing.
        whileModelWorks = turn(13, "running", peer);
        const cardAnswer: Sender = { id: MessageId.make("card-answer:1"), createdBy: "agent" };
        assert.strictEqual(yield* endTurn(12, cardAnswer), 10);
        yield* Queue.take(ended);
        assert.lengthOf(yield* reviews, 0);

        whileModelWorks = [];
        assert.strictEqual(yield* endTurn(13, peer), 10);
        yield* Queue.take(ended);
        assert.lengthOf(yield* reviews, 1);
        assert.include(prompts.at(-1), "USER: Message 9");
        assert.include(prompts.at(-1), "T3 OR ANOTHER BOT: Message 10");

        assert.strictEqual(yield* endTurn(9), 0);
        assert.strictEqual(yield* endTurn(14), 1);
      }),
    );
    assert.lengthOf(prompts, 2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderReplayHarness.layerWithRegistry(
          { name: "bot-note-reviews" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
        BotStore.layerMemory,
        ServerSettings.layerTest({ botNoteReviewBotIds: [primaryBot.id] }),
        Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
            ...registry,
            getProviders: Effect.succeed([claude]),
          })),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
      ),
    ),
  ),
);

it("uses the Bot's own provider when it has a tested model, else another that does", () => {
  const choose = (own: ServerProvider, providers: ReadonlyArray<ServerProvider>) =>
    BotNoteReviews.noteReviewModel({
      providers,
      ownInstanceId: own.instanceId,
      nowMs: 0,
    });
  const sonnetHigh = {
    instanceId: claude.instanceId,
    model: "claude-sonnet-5-6",
    options: [{ id: "effort", value: "high" }],
  };
  const neonLow = {
    instanceId: antigravity.instanceId,
    model: "gemini-4-neon",
    options: [{ id: "thought_level", value: "low" }],
  };
  const signedOut = { ...claude, auth: { status: "unauthenticated" as const } };
  const withoutTextGeneration = { ...antigravity, supportsTextGeneration: false };

  assert.deepStrictEqual(choose(claude, [antigravity, claude]), sonnetHigh);
  assert.deepStrictEqual(choose(antigravity, [claude, antigravity]), neonLow);
  assert.deepStrictEqual(choose(codex, [codex, claude]), sonnetHigh);
  assert.deepStrictEqual(choose(claude, [signedOut, antigravity]), neonLow);
  assert.deepStrictEqual(choose(antigravity, [withoutTextGeneration, claude]), sonnetHigh);
  assert.isNull(choose(codex, [codex, signedOut, withoutTextGeneration]));
});

it("applies only edits that match one place, quote what was read and fit the note", () => {
  const notes = {
    now: "# NOW\n\n- Send the draft to Ana.\n- Book the room.\n- Call back.\n- Call back.",
    memory: `- The office is in Lima.\n${"x".repeat(4_060)}`,
  };
  const evidence = "[2026-01-02] USER: Ana has the draft,\n  > and I booked   the room.";
  const edit = (change: Partial<NoteEdit>): NoteEdit => ({
    note: "now",
    old: "",
    new: "",
    proof: "Ana has the draft",
    why: "",
    ...change,
  });
  const { notes: after, applied } = BotNoteReviews.applyNoteEdits(
    notes,
    [
      edit({ old: "Send the draft to Ana", new: "Ask Ana about the draft" }),
      edit({ old: "- Book the room.", proof: "and I booked the room" }),
      edit({ new: "- Wait for Ana.", proof: "ana has the draft, and I booked" }),
      edit({ old: "- Call back.", new: "- Called." }),
      edit({ old: "Send the draft to Ana", new: "Changed by the Bot meanwhile" }),
      edit({ old: "NOW", new: "LATER", proof: "Ana lost the draft" }),
      edit({ old: "NOW", new: "LATER", proof: " " }),
      edit({ note: "memory", old: "Lima", new: "Lima, on the third floor" }),
    ],
    evidence,
  );
  assert.strictEqual(
    after.now,
    "# NOW\n\n- Ask Ana about the draft.\n- Call back.\n- Call back.\n- Wait for Ana.",
  );
  assert.strictEqual(after.memory, notes.memory);
  assert.lengthOf(applied, 3);
});

it.effect("undoes a check once, unless a note it changed has changed since", () =>
  Effect.gen(function* () {
    const store = yield* BotStore.BotStore;
    const botId = primaryBot.id;
    const before = { now: "- Ship the beta.", memory: "- Lives in Lima." };
    const after = { ...before, now: "- Announce the beta." };
    yield* store.insert(primaryBot, undefined, { soul: "", ...before });
    const save = (at: string) =>
      store.saveNoteReview({
        botId,
        at,
        before,
        after,
        edits: [{ note: "now", old: before.now, new: after.now, proof: "", why: "" }],
        undoneAt: null,
      });
    const undo = (at: string) =>
      store.undoNoteReview({ botId, at, undoneAt: "2026-01-03T00:00:00.000Z" });

    const first = "2026-01-01T00:00:00.000Z";
    assert.isTrue(yield* save(first));
    yield* store.writeDocuments(botId, { memory: "- Moved to Cusco." });
    assert.isTrue(yield* undo(first));
    const undone = yield* store.readDocuments(botId);
    assert.strictEqual(undone.now, before.now);
    assert.strictEqual(undone.memory, "- Moved to Cusco.");
    assert.isFalse(yield* undo(first));

    const second = "2026-01-02T00:00:00.000Z";
    yield* store.writeDocuments(botId, before);
    assert.isTrue(yield* save(second));
    yield* store.writeDocuments(botId, { now: "- Announce the beta on Friday." });
    assert.isFalse(yield* undo(second));
    assert.strictEqual((yield* store.readDocuments(botId)).now, "- Announce the beta on Friday.");
  }).pipe(Effect.provide(BotStore.layerMemory)),
);
