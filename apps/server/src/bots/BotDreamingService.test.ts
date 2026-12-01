import { describe, expect, it } from "@effect/vitest";
import {
  BotId,
  type BotRecord,
  BotSlug,
  DEFAULT_BOT_PROACTIVE_CONFIG,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT, buildBotSessionHandoffPrompt } from "@t3tools/shared/botDreaming";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as IdleCompactionService from "../orchestration-v2/IdleCompactionService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BOT_DREAMING_IDLE_DELAY_MS } from "./BotDreaming.ts";
import {
  at,
  botProjection,
  botRecords,
  botThreadId,
  MINUTE_MS,
  NOW_MS,
} from "./BotDreaming.testFixtures.ts";
import * as BotDreamingService from "./BotDreamingService.ts";
import { BOT_SESSION_HANDOFF_THRESHOLD_TOKENS } from "./BotSessionHandoff.ts";
import * as BotStore from "./BotStore.ts";

const bot: BotRecord = {
  id: BotId.make("bot"),
  slug: BotSlug.make("bot"),
  name: "Bot",
  role: "",
  groupName: null,
  icon: "bot",
  color: "blue",
  isPrimary: false,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "model" },
  runtimeMode: "full-access",
  tools: [],
  mcpServerNames: [],
  customMcpServers: {},
  skills: [],
  systemPromptMode: "preset",
  proactive: DEFAULT_BOT_PROACTIVE_CONFIG,
  muted: false,
  threadId: botThreadId,
  folderPath: "/bots/bot",
  archivedAt: null,
  createdAt: DateTime.formatIso(at()),
  updatedAt: DateTime.formatIso(at()),
};

const botStore = Layer.mock(BotStore.BotStore)({
  findByThreadId: (threadId: ThreadId) =>
    Effect.succeed(threadId === botThreadId ? Option.some(bot) : Option.none()),
  listExchangesForBot: () => Effect.succeed([]),
});

const completed = (run: ReturnType<typeof botRecords>["runs"][number]) =>
  ({
    id: EventId.make(`completed-${run.id}`),
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    occurredAt: at(),
    payload: run,
  }) satisfies OrchestrationV2DomainEvent;

type Records = ReturnType<typeof botRecords>;
type Dispatched = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** Appends a completed run the server prompted, as the Orchestrator records it. */
function withServerRun(records: Records, name: string, text: string): Records {
  const last = records.runs.at(-1)!;
  const run = {
    ...last,
    id: RunId.make(`run-${name}`),
    ordinal: last.ordinal + 1,
    userMessageId: MessageId.make(`message-${name}`),
  };
  return {
    ...records,
    runs: [...records.runs, run],
    messages: [
      ...records.messages,
      {
        ...records.messages[0]!,
        id: run.userMessageId,
        runId: run.id,
        text,
        createdBy: "agent",
        creationSource: "server",
      },
    ],
  };
}

/**
 * Runs the service against `records`, which the test may replace between events. Each `settle`
 * offers one completion and waits until the service has finished acting on it.
 */
const withDreamingService = <A, E>(
  initial: Records,
  body: (harness: {
    readonly dispatched: ReadonlyArray<Dispatched>;
    readonly setRecords: (records: Records) => void;
    readonly settle: (run: Records["runs"][number]) => Effect.Effect<void>;
    readonly startSettling: (run: Records["runs"][number]) => Effect.Effect<void>;
    readonly awaitSettled: Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    let records = initial;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const settled = yield* Queue.unbounded<void>();
    const dispatched: Array<Dispatched> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "BotDreamingService.actWhenDue") Queue.offerUnsafe(settled, undefined);
        };
        return span;
      },
    });
    const dependencies = Layer.mergeAll(
      botStore,
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.fromQueue(events),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type === "message.dispatch") dispatched.push(command);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThread: () => Effect.sync(() => records.thread),
        getThreadRecords: () => Effect.sync(() => botProjection(records)),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    );
    const startSettling = (run: Records["runs"][number]) =>
      Queue.offer(events, completed(run)).pipe(Effect.asVoid);
    const awaitSettled = Queue.take(settled);
    return yield* Effect.gen(function* () {
      const service = yield* BotDreamingService.make;
      yield* service.start();
      return yield* body({
        dispatched,
        setRecords: (next) => {
          records = next;
        },
        settle: (run) => startSettling(run).pipe(Effect.andThen(awaitSettled)),
        startSettling,
        awaitSettled,
      });
    }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
  });

const answered = (records: Records, reply: string): Records => ({
  ...records,
  messages: [
    ...records.messages,
    {
      ...records.messages[0]!,
      id: MessageId.make(`reply-${records.runs[0]!.id}`),
      role: "assistant",
      text: reply,
      createdAt: at(),
    },
  ],
});

describe("BotDreamingService", () => {
  it.effect(
    "consolidates a Bot past the threshold at once, then hands off to one fresh session",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const initial = answered(
          botRecords({ usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS + 5_000 }),
          "Release plan ready.",
        );
        const dispatched = yield* withDreamingService(initial, (harness) =>
          Effect.gen(function* () {
            yield* harness.settle(initial.runs[0]!);
            yield* harness.settle(initial.runs[0]!);

            const dreamed = withServerRun(initial, "dream", BOT_DREAMING_PROMPT);
            harness.setRecords(dreamed);
            yield* harness.settle(dreamed.runs.at(-1)!);
            yield* harness.settle(dreamed.runs.at(-1)!);

            const handedOff = withServerRun(dreamed, "handoff", harness.dispatched.at(-1)!.text);
            harness.setRecords(handedOff);
            yield* harness.settle(handedOff.runs.at(-1)!);
            return harness.dispatched;
          }),
        );

        expect(dispatched.map((command) => command.commandId)).toEqual([
          "server:bot-dream:bot-thread:run-1",
          "server:bot-dream:bot-thread:run-1",
          "server:bot-handoff:bot-thread:run-dream",
          "server:bot-handoff:bot-thread:run-dream",
        ]);
        expect(dispatched[0]).toMatchObject({ text: BOT_DREAMING_PROMPT });
        expect(dispatched[0]?.freshContext).toBeUndefined();
        const handoff = dispatched[2]!;
        expect(handoff).toMatchObject({
          messageId: "bot-handoff:bot-thread:run-dream",
          threadId: botThreadId,
          createdBy: "agent",
          creationSource: "server",
          freshContext: true,
          dispatchMode: { type: "start_immediately" },
          text: buildBotSessionHandoffPrompt([
            { message: "Plan the release", reply: "Release plan ready." },
          ]),
        });
        expect(handoff.text).toContain("Plan the release");
        expect(handoff.text).toContain("Release plan ready.");
        expect(dispatched[3]).toEqual(handoff);
      }),
  );

  it.effect("consolidates an idle Claude Bot below the threshold and never compacts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const initial = botRecords({ usedTokens: 120_000, cacheExpiresInMs: 60 * MINUTE_MS });
      const dispatched = yield* withDreamingService(initial, (harness) =>
        Effect.gen(function* () {
          yield* harness.startSettling(initial.runs[0]!);
          yield* TestClock.adjust(BOT_DREAMING_IDLE_DELAY_MS);
          yield* harness.awaitSettled;

          const dreamed = withServerRun(initial, "dream", BOT_DREAMING_PROMPT);
          harness.setRecords(dreamed);
          yield* harness.settle(dreamed.runs.at(-1)!);
          return harness.dispatched;
        }),
      );

      expect(dispatched.map((command) => [command.commandId, command.text])).toEqual([
        ["server:bot-dream:bot-thread:run-1", BOT_DREAMING_PROMPT],
      ]);
    }),
  );

  it.effect("never hands off a thread that has no Bot", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const large = botRecords({ usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS + 5_000 });
      const otherThreadId = ThreadId.make("coding-thread");
      const initial = {
        ...large,
        thread: { ...large.thread, id: otherThreadId },
        runs: large.runs.map((run) => ({ ...run, threadId: otherThreadId })),
      };
      const dispatched = yield* withDreamingService(initial, (harness) =>
        Effect.gen(function* () {
          const dreamed = withServerRun(initial, "dream", BOT_DREAMING_PROMPT);
          yield* harness.settle(initial.runs[0]!);
          harness.setRecords(dreamed);
          yield* harness.settle(dreamed.runs.at(-1)!);
          return harness.dispatched;
        }),
      );
      expect(dispatched).toEqual([]);
    }),
  );

  it.effect("leaves Bot threads out of idle compaction", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const records = botRecords({ cacheExpiresInMs: 2 * MINUTE_MS, usedTokens: 250_000 });
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "IdleCompactionService.compactWhenDue")
              Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      const dependencies = Layer.mergeAll(
        botStore,
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make(completed(records.runs[0]!)),
          dispatch: () =>
            Effect.sync(() => {
              dispatches++;
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(records.thread),
          getThreadRecords: () => Effect.succeed(botProjection(records)),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            idleCompaction: "beforeCacheExpires",
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* IdleCompactionService.make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatches).toBe(0);
    }),
  );
});
