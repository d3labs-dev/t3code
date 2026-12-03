import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ThreadId } from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import { BOT_SCOUT_PROMPT } from "@t3tools/shared/botProactive";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotDreamingService from "./BotDreamingService.ts";
import { botProjection, botRecords, botThreadId, NOW_MS } from "./BotDreaming.testFixtures.ts";
import { scoutModelSelectionFor } from "./BotHeartbeat.ts";
import { primaryBot } from "./BotHeartbeat.testFixtures.ts";
import * as BotFolders from "./BotFolders.ts";
import * as BotHeartbeatService from "./BotHeartbeatService.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

interface Sent {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly freshContext: boolean;
}

/** One Bot whose thread finished a long turn at NOW_MS, so a check-in and a dream are both due later. */
const serverHarness = Effect.gen(function* () {
  yield* TestClock.setTime(NOW_MS);
  const records = botRecords();
  const state = { scoutThreadId: null as ThreadId | null, scoutThreadsCreated: 0 };
  const sent: Array<Sent> = [];
  const synced = yield* Queue.unbounded<string>();
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (...args) => {
        end(...args);
        if (span.name.endsWith(".syncCheckInTask") || span.name.endsWith(".syncDreamTask")) {
          Queue.offerUnsafe(synced, span.name);
        }
      };
      return span;
    },
  });

  const botDependencies = Layer.mergeAll(
    Layer.mock(BotService.BotService)({
      subscribeList: () =>
        Stream.make({
          bots: [{ bot: primaryBot, status: "idle" as const }],
          availableMcpServers: [],
          backingProjectId: null,
          codingThreads: [],
        }),
    }),
    Layer.mock(BotStore.BotStore)({
      listExchangesForBot: () => Effect.succeed([]),
      getHeartbeatThreadId: () => Effect.sync(() => Option.fromNullOr(state.scoutThreadId)),
      setHeartbeatThreadId: ({ threadId }) =>
        Effect.sync(() => {
          state.scoutThreadId = threadId;
        }),
      findByHeartbeatThreadId: (threadId) =>
        Effect.sync(() =>
          threadId === state.scoutThreadId ? Option.some(primaryBot) : Option.none(),
        ),
      findByThreadId: (threadId) =>
        Effect.succeed(threadId === botThreadId ? Option.some(primaryBot) : Option.none()),
    }),
    Layer.mock(BotFolders.BotFolders)({
      root: "/bots",
      sharedDir: "/bots/_shared",
      folderFor: () => primaryBot.folderPath,
      readDocuments: () =>
        Effect.succeed({ soul: "", now: "- Merge PR #286", memory: "", heartbeat: "" }),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.never,
      dispatch: (command) =>
        Effect.sync(() => {
          if (command.type === "thread.create") state.scoutThreadsCreated += 1;
          return { sequence: 1, storedEvents: [] };
        }),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: (threadId) =>
        Effect.succeed(
          threadId === botThreadId
            ? records.thread
            : {
                ...records.thread,
                id: threadId,
                modelSelection: scoutModelSelectionFor(records.thread.modelSelection),
              },
        ),
      findThread: (threadId) =>
        Effect.succeed(
          threadId === state.scoutThreadId ? { ...records.thread, id: threadId } : null,
        ),
      getThreadRecords: (threadId) =>
        Effect.succeed(
          threadId === botThreadId
            ? botProjection(records)
            : botProjection({ ...records, runs: [], messages: [] }),
        ),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    }),
  );

  /** Starts the server's scheduled tasks and Bot workers, then runs the first scheduler pass. */
  const boot = Effect.scoped(
    Effect.gen(function* () {
      const passes = new Map<string, Effect.Effect<void>>();
      const scheduledTasks = ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed({
                  deletedAt: null,
                  archivedAt: null,
                  projectId: records.thread.projectId,
                } as never),
              getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
              sendToThread: (input) =>
                Effect.sync(() => {
                  sent.push({
                    threadId: input.threadId,
                    text: input.text,
                    freshContext: input.freshContext === true,
                  });
                  return {} as never;
                }),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            NodeCrypto.layer,
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, runDueWork: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  passes.set(name, runDueWork.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
        ),
      );
      const workers = Layer.mergeAll(
        Layer.effectDiscard(
          BotHeartbeatService.make.pipe(Effect.flatMap((service) => service.start())),
        ),
        Layer.effectDiscard(
          BotDreamingService.make.pipe(Effect.flatMap((service) => service.start())),
        ),
      ).pipe(Layer.provide(botDependencies));
      const context = yield* Layer.build(Layer.provideMerge(workers, scheduledTasks));
      yield* Queue.take(synced);
      yield* Queue.take(synced);
      yield* passes.get("scheduled-tasks")!;
      return (yield* ScheduledTaskService.ScheduledTaskService.pipe(
        Effect.flatMap((service) => service.list()),
        Effect.provideContext(context),
      )).tasks;
    }),
  ).pipe(Effect.withTracer(tracer));

  return { state, sent, boot };
});

describe("Bot scheduled tasks", () => {
  it.effect("a check-in and a dream overdue across a restart run on the first scheduler pass", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness;
      yield* harness.boot;
      const beforeRestart = [...harness.sent];

      yield* TestClock.adjust("2 hours");
      yield* harness.boot;

      expect(beforeRestart).toEqual([]);
      expect(harness.sent.toSorted((a, b) => a.text.localeCompare(b.text))).toEqual([
        { threadId: harness.state.scoutThreadId, text: BOT_SCOUT_PROMPT, freshContext: true },
        { threadId: botThreadId, text: BOT_DREAMING_PROMPT, freshContext: false },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("an existing Bot gets its check-in and dream tasks on boot, exactly once", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness;
      const firstBoot = yield* harness.boot;
      const secondBoot = yield* harness.boot;

      const summary = (tasks: typeof firstBoot) =>
        tasks
          .map((task) => ({
            id: task.id,
            threadId: task.threadId,
            threadMode: task.threadMode,
            updatedAt: task.updatedAt,
            nextRunAt: task.nextRunAt,
          }))
          .toSorted((a, b) => a.id.localeCompare(b.id));
      expect(summary(firstBoot).map((task) => [task.id, task.threadId, task.threadMode])).toEqual([
        ["bot-checkin:kelsier", harness.state.scoutThreadId, "fresh_session"],
        ["bot-dream:kelsier", botThreadId, "continue"],
      ]);
      expect(summary(secondBoot)).toEqual(summary(firstBoot));
      expect(harness.state.scoutThreadsCreated).toBe(1);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
