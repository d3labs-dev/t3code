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
import { BOT_DREAMING_CHECK_INTERVAL_MS, botDreamingAction } from "./BotDreaming.ts";
import { disableBotTask, saveBotTask, syncBotTasks } from "./BotScheduledTasks.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const resubscribe = Schedule.spaced(Duration.seconds(5));

const DREAM_TASK_PREFIX = "bot-dream:";
const DREAM_RUN_LOOKBACK = 32;
const dreamTaskId = (bot: BotRecord) => ScheduledTaskId.make(`${DREAM_TASK_PREFIX}${bot.id}`);

/**
 * Each Bot's scheduled task `bot-dream:<botId>` asks it, in its own thread, to consolidate its NOW
 * and MEMORY once it has been idle long enough; the task's gate skips every other occurrence.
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
        // Enough recent runs to find the last consolidation and any compaction since it, plus
        // active runs that hold background work and rolled-back runs whose items it ignores.
        latestRunLimit: DREAM_RUN_LOOKBACK,
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        providerThreadIds: activeProviderThreadIds,
        providerTurnThreadIds: activeProviderThreadIds,
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
    const runIds = records.runs.map((run) => run.id);
    const { messages, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["messages", "turnItems"],
      {
        messageRunIds: runIds,
        messageRoles: ["user"],
        turnItemRunIds: runIds,
        turnItemTypes: ["compaction"],
      },
    );
    // A dream turn would take the news meant for the Bot's next real turn.
    const inbox = yield* bots.readInbox(bot.value.id);
    return botDreamingAction({ ...records, messages }, bot.value, {
      hasUnreadBotNews: inbox.items.length > 0,
      recentTurnItems: turnItems,
    });
  });

  const mayDream = Effect.fn("BotDreamingService.mayDream")(function* (task: ScheduledTask) {
    if (task.threadId === null) return false;
    const action = yield* nextAction(task.threadId);
    if (action?.kind !== "dream") return false;
    return DateTime.toEpochMillis(yield* DateTime.now) >= action.startMs;
  });

  const compactAfterDream = Effect.fn("BotDreamingService.compactAfterDream")(
    function* (threadId: ThreadId) {
      const action = yield* nextAction(threadId);
      if (action?.kind !== "compact_after_dream") return;
      // One compaction per consolidation, even across duplicate events.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-compact:${threadId}:${action.runId}`),
        messageId: MessageId.make(`bot-compact:${threadId}:${action.runId}`),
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
      if (bot.archivedAt !== null || bot.muted) {
        return yield* disableBotTask(scheduledTasks, existing);
      }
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

  const forgetOwnDocumentsOnCompaction = Effect.fn(
    "BotDreamingService.forgetOwnDocumentsOnCompaction",
  )(
    function* (threadId: ThreadId) {
      const bot = yield* bots.findByThreadId(threadId);
      if (Option.isNone(bot)) return;
      yield* bots.forgetSeenOwnDocuments(bot.value.id);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Couldn't clear Bot document digests after compaction.", {
            threadId,
            cause,
          }),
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
        key: (bot) => [bot.id, bot.name, bot.threadId, bot.archivedAt, bot.muted],
        taskId: dreamTaskId,
        sync: syncDreamTask,
      }),
    );
    const compactions = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type === "run.updated" && event.payload.status === "completed") {
          return FiberMap.run(compactions, event.threadId, compactAfterDream(event.threadId));
        }
        if (
          (event.type === "turn-item.created" || event.type === "turn-item.updated") &&
          event.payload.type === "compaction" &&
          event.payload.status === "completed"
        ) {
          return forgetOwnDocumentsOnCompaction(event.threadId);
        }
        return Effect.void;
      }),
    );
  });
  return { start };
});
