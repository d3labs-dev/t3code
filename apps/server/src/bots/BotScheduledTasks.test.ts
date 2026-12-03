import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  type BotRecord,
  DEFAULT_SERVER_SETTINGS,
  type ScheduledTask,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
import { at, botProjection, botRecords, botThreadId, NOW_MS } from "./BotDreaming.testFixtures.ts";
import { primaryBot } from "./Bot.testFixtures.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

interface Sent {
  readonly threadId: ThreadId;
  readonly text: string;
  readonly freshContext: boolean;
}

const MINUTE = 60_000;

/**
 * One Bot whose provider compacted its context in the turn it finished at NOW_MS, so a dream is
 * due 15 minutes later.
 */
const serverHarness = (initialBot: BotRecord = primaryBot) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const records = botRecords({ usedTokens: 20_000 });
    records.turnItems = [
      {
        id: TurnItemId.make("provider-compaction"),
        threadId: botThreadId,
        runId: records.runs[0]!.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: at(),
        completedAt: at(),
        updatedAt: at(),
        type: "compaction",
        driver: null,
      },
    ];
    const bots = yield* SubscriptionRef.make(initialBot);
    const sent: Array<Sent> = [];

    const botDependencies = Layer.mergeAll(
      Layer.mock(BotService.BotService)({
        subscribeList: () =>
          SubscriptionRef.changes(bots).pipe(
            Stream.map((bot) => ({
              bots: [{ bot, status: "idle" as const }],
              availableMcpServers: [],
              backingProjectId: null,
              codingThreads: [],
            })),
          ),
      }),
      Layer.mock(BotStore.BotStore)({
        readInbox: () => Effect.succeed({ items: [], olderCount: 0 }),
        findByThreadId: (threadId) =>
          SubscriptionRef.get(bots).pipe(
            Effect.map((bot) => (threadId === botThreadId ? Option.some(bot) : Option.none())),
          ),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.never,
        dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThread: () => Effect.sync(() => records.thread),
        getThreadRecords: () => Effect.sync(() => botProjection(records)),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    );

    /** Starts the server's scheduled tasks and Bot workers in the caller's scope. */
    const start = Effect.gen(function* () {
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
      const workers = Layer.effectDiscard(
        BotDreamingService.make.pipe(Effect.flatMap((service) => service.start())),
      ).pipe(Layer.provide(botDependencies));
      const context = yield* Layer.build(Layer.provideMerge(workers, scheduledTasks));
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const tasksWhere = (predicate: (tasks: ReadonlyArray<ScheduledTask>) => boolean) =>
        service.subscribeList().pipe(
          Stream.map((list) => list.tasks),
          Stream.filter(predicate),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      const tasks = yield* tasksWhere((all) => all.length === 1);
      return { pass: passes.get("scheduled-tasks")!, tasks, tasksWhere };
    });

    return { bots, sent, start };
  });

describe("Bot scheduled tasks", () => {
  it.effect("a dream overdue across a restart runs on the first scheduler pass", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      yield* Effect.scoped(harness.start.pipe(Effect.flatMap((server) => server.pass)));
      const beforeRestart = [...harness.sent];

      yield* TestClock.adjust("2 hours");
      yield* Effect.scoped(harness.start.pipe(Effect.flatMap((server) => server.pass)));

      expect(beforeRestart).toEqual([]);
      expect(harness.sent).toEqual([
        { threadId: botThreadId, text: BOT_DREAMING_PROMPT, freshContext: false },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("an existing Bot gets its dream task on boot, exactly once", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const firstBoot = yield* Effect.scoped(harness.start).pipe(Effect.map((s) => s.tasks));
      const secondBoot = yield* Effect.scoped(harness.start).pipe(Effect.map((s) => s.tasks));

      const summary = (tasks: ReadonlyArray<ScheduledTask>) =>
        tasks.map((task) => ({
          id: task.id,
          threadId: task.threadId,
          threadMode: task.threadMode,
          updatedAt: task.updatedAt,
          nextRunAt: task.nextRunAt,
        }));
      expect(summary(firstBoot).map((task) => [task.id, task.threadId, task.threadMode])).toEqual([
        ["bot-dream:kelsier", botThreadId, "continue"],
      ]);
      expect(summary(secondBoot)).toEqual(summary(firstBoot));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a dream waits until the Bot has been idle for 15 minutes", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const counts = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          yield* TestClock.adjust(10 * MINUTE);
          yield* server.pass;
          const atTen = harness.sent.length;
          yield* TestClock.adjust(10 * MINUTE);
          yield* server.pass;
          return { atTen, atTwenty: harness.sent.length };
        }),
      );

      expect(counts).toEqual({ atTen: 0, atTwenty: 1 });
      expect(harness.sent[0]).toMatchObject({ threadId: botThreadId, text: BOT_DREAMING_PROMPT });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("muting the Bot pauses its dream task", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const paused = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          yield* SubscriptionRef.set(harness.bots, { ...primaryBot, muted: true });
          return yield* server.tasksWhere((tasks) => tasks.every((task) => !task.enabled));
        }),
      );

      expect(paused.map((task) => [task.id, task.enabled])).toEqual([["bot-dream:kelsier", false]]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
