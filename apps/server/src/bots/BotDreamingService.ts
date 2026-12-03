import {
  type BotRecord,
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  type ScheduledTask,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  BOT_DREAMING_CHECK_INTERVAL_MS,
  BOT_DREAMING_FALLBACK_TURNS,
  botDreamingAction,
} from "./BotDreaming.ts";
import { disableBotTask, saveBotTask, syncBotTasks } from "./BotScheduledTasks.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const resubscribe = Schedule.spaced(Duration.seconds(5));

const DREAM_TASK_PREFIX = "bot-dream:";
const dreamTaskId = (bot: BotRecord) => ScheduledTaskId.make(`${DREAM_TASK_PREFIX}${bot.id}`);

/**
 * Each Bot's scheduled task `bot-dream:<botId>` asks it, in its own thread, to consolidate NOW.md
 * and MEMORY.md once it has been idle long enough; the task's gate skips every other occurrence.
 * When a consolidation completes, providers that have one get a native `/compact`.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bots = yield* BotStore.BotStore;
  const botService = yield* BotService.BotService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  const nextAction = Effect.fn("BotDreamingService.nextAction")(function* (threadId: ThreadId) {
    const bot = yield* bots.findByThreadId(threadId);
    if (Option.isNone(bot)) return null;
    const thread = yield* projections.getThread(threadId);
    if (
      !resolveProjectProviderInstanceEnabled(
        yield* settings.getSettings,
        thread.projectId,
        thread.providerInstanceId,
      )
    )
      return null;
    const activeProviderThreadIds =
      thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
    const records = yield* projections.getThreadRecords(
      threadId,
      [
        "runs",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
        "contextTransfers",
      ],
      {
        turnItemStatuses: ["pending", "running", "waiting"],
        // Enough recent runs to count turns since the last consolidation, plus active runs
        // that hold background work and rolled-back runs whose items it ignores.
        latestRunLimit: BOT_DREAMING_FALLBACK_TURNS * 2,
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        providerThreadIds: activeProviderThreadIds,
        providerTurnThreadIds: activeProviderThreadIds,
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: records.runs.map((run) => run.id),
      messageRoles: ["user"],
    });
    const exchanges = yield* bots.listExchangesForBot(bot.value.id);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const action = botDreamingAction(
      { ...records, messages },
      bot.value,
      { hasPendingBotExchanges: exchanges.some((exchange) => exchange.status === "pending") },
      nowMs,
    );
    return action === null ? null : { action, nowMs };
  });

  const mayDream = Effect.fn("BotDreamingService.mayDream")(
    function* (task: ScheduledTask) {
      if (task.threadId === null) return false;
      const next = yield* nextAction(task.threadId);
      return next?.action.kind === "dream" && next.nowMs >= next.action.startMs;
    },
    (effect, task) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bot dreaming skipped", { taskId: task.id, cause }).pipe(
            Effect.as(false),
          ),
        ),
      ),
  );

  const compactAfterDream = Effect.fn("BotDreamingService.compactAfterDream")(
    function* (threadId: ThreadId) {
      const next = yield* nextAction(threadId);
      if (next?.action.kind !== "compact_after_dream") return;
      // One compaction per consolidation, even across duplicate events.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-compact:${threadId}:${next.action.runId}`),
        messageId: MessageId.make(`bot-compact:${threadId}:${next.action.runId}`),
        threadId,
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("bot compaction skipped", { threadId, cause })),
      ),
  );

  const syncDreamTask = Effect.fn("BotDreamingService.syncDreamTask")(
    function* (bot: BotRecord, existing: ScheduledTask | undefined) {
      if (bot.archivedAt !== null) return yield* disableBotTask(scheduledTasks, existing);
      const thread = yield* projections.getThread(bot.threadId);
      yield* saveBotTask(scheduledTasks, existing, {
        id: dreamTaskId(bot),
        title: `${bot.name} memory consolidation`,
        prompt: BOT_DREAMING_PROMPT,
        enabled: true,
        schedule: { type: "interval", everyMs: BOT_DREAMING_CHECK_INTERVAL_MS },
        projectId: thread.projectId,
        threadId: bot.threadId,
        threadMode: "continue",
        workspaceStrategy: { type: "root" },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, bot) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bot dreaming task sync failed", { botId: bot.id, cause }),
        ),
      ),
  );

  const start = Effect.fn("BotDreamingService.start")(function* () {
    yield* scheduledTasks.registerRunGate(DREAM_TASK_PREFIX, mayDream);
    yield* forkParked(
      syncBotTasks({
        scheduledTasks,
        bots: botService.subscribeList().pipe(
          Stream.tapCause((cause) => Effect.logWarning("bot dreaming list failed", { cause })),
          Stream.retry(resubscribe),
        ),
        key: (bot) => [bot.id, bot.name, bot.threadId, bot.archivedAt],
        taskId: dreamTaskId,
        sync: syncDreamTask,
      }),
    );
    const compactions = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(compactions, event.threadId, compactAfterDream(event.threadId))
          : Effect.void,
      ),
    );
  });
  return { start };
});
