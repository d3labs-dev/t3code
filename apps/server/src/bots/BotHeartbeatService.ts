import {
  type BotRecord,
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ScheduledTask,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import {
  BOT_SCOUT_PROMPT,
  buildBotCheckInHandoffPrompt,
  isBotNoReplyMessage,
} from "@t3tools/shared/botProactive";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { SubagentThreadParent } from "../orchestration-v2/SubagentThreadParent.ts";
import { forkParked } from "../serverActivation.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotFolders from "./BotFolders.ts";
import {
  ACTIVE_RUN_STATUSES,
  scoutModelSelectionFor,
  shouldRunBotHeartbeatScout,
} from "./BotHeartbeat.ts";
import { disableBotTask, saveBotTask, syncBotTasks } from "./BotScheduledTasks.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const isProactivePrimary = (bot: BotRecord) =>
  bot.isPrimary && bot.proactive.enabled && !bot.muted && bot.archivedAt === null;

const resubscribe = Schedule.spaced(Duration.seconds(5));

const CHECK_IN_TASK_PREFIX = "bot-checkin:";
const checkInTaskId = (bot: BotRecord) => ScheduledTaskId.make(`${CHECK_IN_TASK_PREFIX}${bot.id}`);

/**
 * Checks in for the primary Bot through its scheduled task `bot-checkin:<botId>`, bound to a hidden
 * scout thread that runs each check-in in a fresh session on the scout model. The task's gate skips
 * a check-in the scout does not need, and only a brief that is not `NO_REPLY` reaches the Bot.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const bots = yield* BotStore.BotStore;
  const folders = yield* BotFolders.BotFolders;
  const botService = yield* BotService.BotService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;

  const liveScoutThreadId = Effect.fn("BotHeartbeatService.liveScoutThreadId")(function* (
    bot: BotRecord,
  ) {
    const stored = yield* bots.getHeartbeatThreadId(bot.id);
    if (Option.isNone(stored)) return null;
    const thread = yield* projections.findThread(stored.value);
    return thread === null || thread.deletedAt !== null ? null : thread.id;
  });

  const createScoutThread = Effect.fn("BotHeartbeatService.createScoutThread")(function* (
    bot: BotRecord,
    mainThread: OrchestrationV2AppThread,
  ) {
    const threadId = ThreadId.make(`thread:bot-scout:${bot.id}:${yield* randomUuidV4}`);
    yield* orchestrator
      .dispatch({
        type: "thread.create",
        commandId: CommandId.make(`server:bot-scout-thread:${threadId}`),
        threadId,
        projectId: mainThread.projectId,
        title: `${bot.name} check-in`,
        modelSelection: scoutModelSelectionFor(mainThread.modelSelection),
        runtimeMode: mainThread.runtimeMode,
        interactionMode: "default",
        branch: null,
        worktreePath: bot.folderPath,
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(Effect.provideService(SubagentThreadParent, bot.threadId));
    yield* bots.setHeartbeatThreadId({ botId: bot.id, threadId });
    return threadId;
  });

  const syncCheckInTask = Effect.fn("BotHeartbeatService.syncCheckInTask")(
    function* (bot: BotRecord, existing: ScheduledTask | undefined) {
      if (!isProactivePrimary(bot)) return yield* disableBotTask(scheduledTasks, existing);
      const mainThread = yield* projections.getThread(bot.threadId);
      const scoutThreadId =
        (yield* liveScoutThreadId(bot)) ?? (yield* createScoutThread(bot, mainThread));
      yield* saveBotTask(scheduledTasks, existing, {
        id: checkInTaskId(bot),
        title: `${bot.name} check-in`,
        prompt: BOT_SCOUT_PROMPT,
        enabled: true,
        schedule: { type: "interval", everyMs: bot.proactive.intervalMinutes * 60_000 },
        projectId: mainThread.projectId,
        threadId: scoutThreadId,
        threadMode: "fresh_session",
        workspaceStrategy: { type: "root" },
        modelSelection: scoutModelSelectionFor(mainThread.modelSelection),
        runtimeMode: mainThread.runtimeMode,
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "server",
      });
    },
    (effect, bot) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bot check-in task sync failed", { botId: bot.id, cause }),
        ),
      ),
  );

  const mayCheckIn = Effect.fn("BotHeartbeatService.mayCheckIn")(
    function* (task: ScheduledTask) {
      if (task.threadId === null) return false;
      const scoutThreadId = task.threadId;
      const found = yield* bots.findByHeartbeatThreadId(scoutThreadId);
      if (Option.isNone(found) || !isProactivePrimary(found.value)) return false;
      const bot = found.value;
      const mainThread = yield* projections.getThread(bot.threadId);
      if (
        !resolveProjectProviderInstanceEnabled(
          yield* settings.getSettings,
          mainThread.projectId,
          mainThread.modelSelection.instanceId,
        )
      )
        return false;
      const activeProviderThreadIds =
        mainThread.activeProviderThreadId === null ? [] : [mainThread.activeProviderThreadId];
      const mainThreadRecords = yield* projections.getThreadRecords(
        bot.threadId,
        ["runs", "providerThreads", "runtimeRequests", "turnItems", "contextTransfers"],
        {
          turnItemStatuses: ["pending", "running", "waiting"],
          latestRunLimit: 1,
          runStatuses: [...ACTIVE_RUN_STATUSES, "rolled_back"],
          providerThreadIds: activeProviderThreadIds,
          runtimeRequestStatuses: ["pending"],
          contextTransferStatuses: ["pending"],
        },
      );
      const scoutThreadBusy = (yield* projections.getThreadRecords(scoutThreadId, ["runs"], {
        runStatuses: ACTIVE_RUN_STATUSES,
      })).runs.some((run) => ACTIVE_RUN_STATUSES.includes(run.status));
      const exchanges = yield* bots.listExchangesForBot(bot.id);
      if (
        !shouldRunBotHeartbeatScout({
          bot,
          mainThreadRecords,
          scoutThreadBusy,
          hasPendingBotExchanges: exchanges.some((exchange) => exchange.status === "pending"),
          documents: yield* folders.readDocuments(bot.folderPath),
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        })
      )
        return false;
      // The scout follows the model the Bot's thread runs on now, which a pick in its chat changes.
      const scoutModel = scoutModelSelectionFor(mainThread.modelSelection);
      const scoutThread = yield* projections.getThread(scoutThreadId);
      if (!modelSelectionsEqual(scoutThread.modelSelection, scoutModel)) {
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(
            `server:bot-scout-model:${scoutThreadId}:${yield* randomUuidV4}`,
          ),
          threadId: scoutThreadId,
          modelSelection: scoutModel,
        });
      }
      return true;
    },
    (effect, task) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bot check-in skipped", { taskId: task.id, cause }).pipe(
            Effect.as(false),
          ),
        ),
      ),
  );

  const handOff = Effect.fn("BotHeartbeatService.handOff")(
    function* (scoutThreadId: ThreadId, runId: RunId) {
      const found = yield* bots.findByHeartbeatThreadId(scoutThreadId);
      if (Option.isNone(found)) return;
      const { messages } = yield* projections.getThreadRecords(scoutThreadId, ["messages"], {
        messageRunIds: [runId],
        messageRoles: ["assistant"],
      });
      const brief = messages
        .filter((message) => !message.streaming)
        .toSorted(
          (left, right) =>
            DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
        )[0]?.text;
      if (brief === undefined || isBotNoReplyMessage(brief)) return;
      const bot = yield* bots.get(found.value.id);
      if (Option.isNone(bot) || !isProactivePrimary(bot.value)) return;
      // One handoff per scout run, even across duplicate events; a busy Bot takes it next.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-checkin:${bot.value.id}:${runId}`),
        messageId: MessageId.make(`bot-checkin:${bot.value.id}:${runId}`),
        threadId: bot.value.threadId,
        text: buildBotCheckInHandoffPrompt(brief),
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, scoutThreadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("bot check-in handoff skipped", { scoutThreadId, cause }),
        ),
      ),
  );

  const start = Effect.fn("BotHeartbeatService.start")(function* () {
    yield* scheduledTasks.registerRunGate(CHECK_IN_TASK_PREFIX, mayCheckIn);
    const handoffs = yield* FiberMap.make<RunId>();
    yield* forkParked(
      syncBotTasks({
        scheduledTasks,
        bots: botService.subscribeList().pipe(
          Stream.tapCause((cause) => Effect.logWarning("bot check-in list failed", { cause })),
          Stream.retry(resubscribe),
        ),
        key: (bot) => [bot.id, bot.name, bot.isPrimary, bot.muted, bot.archivedAt, bot.proactive],
        taskId: checkInTaskId,
        sync: syncCheckInTask,
      }),
    );
    yield* forkParked(
      Stream.runForEach(
        orchestrator.streamDomainEvents.pipe(
          Stream.tapCause((cause) => Effect.logWarning("bot check-in events failed", { cause })),
          Stream.retry(resubscribe),
        ),
        (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? FiberMap.run(handoffs, event.payload.id, handOff(event.threadId, event.payload.id), {
                onlyIfMissing: true,
              })
            : Effect.void,
      ),
    );
  });
  return { start };
});
