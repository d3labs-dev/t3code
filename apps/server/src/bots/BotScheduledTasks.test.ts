import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  type BotRecord,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type ScheduledTask,
  type ThreadId,
} from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import { BOT_SCOUT_PROMPT } from "@t3tools/shared/botProactive";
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

const MINUTE = 60_000;

/** What the Bot's thread runs on after a pick in its chat; the scout thread still has the old one. */
const pickedInChat: ModelSelection = {
  instanceId: primaryBot.modelSelection.instanceId,
  model: "model-picked-in-chat",
  options: [{ id: "effort", value: "max" }],
};

const taskById = (tasks: ReadonlyArray<ScheduledTask>, id: string) =>
  tasks.find((task) => task.id === id);

/** One Bot whose thread finished a long turn at NOW_MS, so a check-in and a dream are both due later. */
const serverHarness = (initialBot: BotRecord = primaryBot) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const records = botRecords();
    const bots = yield* SubscriptionRef.make(initialBot);
    const currentBot = SubscriptionRef.get(bots);
    const state = {
      scoutThreadId: null as ThreadId | null,
      scoutModel: null as ModelSelection | null,
      scoutThreadsCreated: 0,
    };
    const sent: Array<Sent> = [];
    const scoutModelSets: Array<ModelSelection> = [];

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
        getHeartbeatThreadId: () => Effect.sync(() => Option.fromNullOr(state.scoutThreadId)),
        setHeartbeatThreadId: ({ threadId }) =>
          Effect.sync(() => {
            state.scoutThreadId = threadId;
          }),
        findByHeartbeatThreadId: (threadId) =>
          currentBot.pipe(
            Effect.map((bot) =>
              threadId === state.scoutThreadId ? Option.some(bot) : Option.none(),
            ),
          ),
        findByThreadId: (threadId) =>
          currentBot.pipe(
            Effect.map((bot) => (threadId === botThreadId ? Option.some(bot) : Option.none())),
          ),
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
            if (command.type === "thread.create") {
              state.scoutThreadsCreated += 1;
              state.scoutModel = command.modelSelection;
            }
            if (command.type === "thread.model-selection.set") {
              scoutModelSets.push(command.modelSelection);
              state.scoutModel = command.modelSelection;
            }
            return { sequence: 1, storedEvents: [] };
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThread: (threadId) =>
          Effect.sync(() =>
            threadId === botThreadId
              ? records.thread
              : { ...records.thread, id: threadId, modelSelection: state.scoutModel! },
          ),
        findThread: (threadId) =>
          Effect.succeed(
            threadId === state.scoutThreadId ? { ...records.thread, id: threadId } : null,
          ),
        getThreadRecords: (threadId) =>
          Effect.sync(() =>
            threadId === botThreadId
              ? botProjection(records)
              : botProjection({ ...records, runs: [], messages: [] }),
          ),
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
      const workers = Layer.mergeAll(
        Layer.effectDiscard(
          BotHeartbeatService.make.pipe(Effect.flatMap((service) => service.start())),
        ),
        Layer.effectDiscard(
          BotDreamingService.make.pipe(Effect.flatMap((service) => service.start())),
        ),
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
      const tasks = yield* tasksWhere((all) => all.length === 2);
      return { pass: passes.get("scheduled-tasks")!, tasks, tasksWhere };
    });

    return { state, records, bots, sent, scoutModelSets, start };
  });

describe("Bot scheduled tasks", () => {
  it.effect("a check-in and a dream overdue across a restart run on the first scheduler pass", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      yield* Effect.scoped(harness.start.pipe(Effect.flatMap((server) => server.pass)));
      const beforeRestart = [...harness.sent];

      yield* TestClock.adjust("2 hours");
      yield* Effect.scoped(harness.start.pipe(Effect.flatMap((server) => server.pass)));

      expect(beforeRestart).toEqual([]);
      expect(harness.sent.toSorted((a, b) => a.text.localeCompare(b.text))).toEqual([
        { threadId: harness.state.scoutThreadId, text: BOT_SCOUT_PROMPT, freshContext: true },
        { threadId: botThreadId, text: BOT_DREAMING_PROMPT, freshContext: false },
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("an existing Bot gets its check-in and dream tasks on boot, exactly once", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const firstBoot = yield* Effect.scoped(harness.start).pipe(Effect.map((s) => s.tasks));
      const secondBoot = yield* Effect.scoped(harness.start).pipe(Effect.map((s) => s.tasks));

      const summary = (tasks: ReadonlyArray<ScheduledTask>) =>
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

  it.effect("a dream waits until the Bot has been idle for 15 minutes", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const dreams = () => harness.sent.filter((sent) => sent.text === BOT_DREAMING_PROMPT);
      const counts = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          yield* TestClock.adjust(10 * MINUTE);
          yield* server.pass;
          const atTen = dreams().length;
          yield* TestClock.adjust(10 * MINUTE);
          yield* server.pass;
          return { atTen, atTwenty: dreams().length };
        }),
      );

      expect(counts).toEqual({ atTen: 0, atTwenty: 1 });
      expect(dreams()[0]).toMatchObject({ threadId: botThreadId });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a check-in outside active hours sends nothing and moves to its next occurrence", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness({
        ...primaryBot,
        proactive: { ...primaryBot.proactive, activeHoursStart: "08:00", activeHoursEnd: "09:00" },
      });
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          const dueAt = taskById(server.tasks, "bot-checkin:kelsier")!.nextRunAt!;
          yield* TestClock.adjust(31 * MINUTE);
          yield* server.pass;
          const after = yield* server.tasksWhere(() => true);
          return { dueAt, nextAt: taskById(after, "bot-checkin:kelsier")!.nextRunAt! };
        }),
      );

      expect(harness.sent.filter((sent) => sent.text === BOT_SCOUT_PROMPT)).toEqual([]);
      expect(Date.parse(result.nextAt)).toBeGreaterThan(Date.parse(result.dueAt));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("muting the Bot pauses its check-in and dream tasks", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      const paused = yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          yield* SubscriptionRef.set(harness.bots, { ...primaryBot, muted: true });
          return yield* server.tasksWhere((tasks) => tasks.every((task) => !task.enabled));
        }),
      );

      expect(paused.map((task) => [task.id, task.enabled]).toSorted()).toEqual([
        ["bot-checkin:kelsier", false],
        ["bot-dream:kelsier", false],
      ]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.effect("a check-in moves the scout to the model the Bot's chat picked since", () =>
    Effect.gen(function* () {
      const harness = yield* serverHarness();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* harness.start;
          harness.records.thread = { ...harness.records.thread, modelSelection: pickedInChat };
          yield* TestClock.adjust(31 * MINUTE);
          yield* server.pass;
        }),
      );

      expect(harness.scoutModelSets).toEqual([scoutModelSelectionFor(pickedInChat)]);
      expect(scoutModelSelectionFor(pickedInChat).options).toEqual([
        { id: "effort", value: "medium" },
      ]);
      expect(harness.sent).toContainEqual({
        threadId: harness.state.scoutThreadId,
        text: BOT_SCOUT_PROMPT,
        freshContext: true,
      });
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
