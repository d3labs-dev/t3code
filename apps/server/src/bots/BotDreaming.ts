import { type BotRecord, idleCompactionOf, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { serverBotPromptKind } from "@t3tools/shared/botPrompts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { IdleCompactionRecords } from "../orchestration-v2/IdleCompaction.ts";

// Room for the conversation a Bot has before it goes idle again, so it dreams before its provider
// compacts mid-conversation.
const BOT_DREAMING_HEADROOM_TOKENS = 50_000;
// Quiet time after the last turn before a dream, on every driver. Claude's 5-minute prompt cache is
// cold by then, which costs one cache write per dream; dreaming mid-conversation costs more.
export const BOT_DREAMING_IDLE_DELAY_MS = 15 * 60_000;
// How often a Bot's dreaming task asks whether a consolidation is due, so one starts at most this
// long after its idle delay.
export const BOT_DREAMING_CHECK_INTERVAL_MS = 5 * 60_000;

export type BotDreamingRecords = IdleCompactionRecords;
type BotDreamingRun = BotDreamingRecords["runs"][number];

export type BotDreamingAction =
  | { readonly kind: "dream"; readonly runId: BotDreamingRun["id"]; readonly startMs: number }
  | { readonly kind: "compact_after_dream"; readonly runId: BotDreamingRun["id"] };

// Drivers whose `/compact` turn reaches the provider's own compaction.
const NATIVE_COMPACTION_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

/**
 * What an idle Bot thread should do next: consolidate its memory files once the thread has been
 * quiet for the idle delay and its provider is about to compact or just did, compact natively right
 * after a consolidation, or nothing.
 */
export function botDreamingAction(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: BotDreamingRecords,
  bot: Pick<BotRecord, "archivedAt" | "muted">,
  options: {
    readonly hasUnreadBotNews: boolean;
    readonly recentTurnItems: ReadonlyArray<
      Pick<OrchestrationV2TurnItem, "type" | "status" | "runId">
    >;
  },
): BotDreamingAction | null {
  if (bot.archivedAt !== null || bot.muted) return null;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const startedRuns = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .toSorted((left, right) => right.ordinal - left.ordinal);
  const latestRun = startedRuns[0];
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  if (
    options.hasUnreadBotNews ||
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) => transfer.targetThreadId === thread.id && transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems,
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const messageById = new Map(messages.map((message) => [message.id, message] as const));
  // A `/compact` someone typed is a compaction to dream after, like the provider's own.
  const isMaintenanceRun = (run: BotDreamingRun) => {
    const message = messageById.get(run.userMessageId);
    return (
      message !== undefined &&
      (idleCompactionOf(message) !== undefined || serverBotPromptKind(message) === "dreaming")
    );
  };
  const latestMessage = messageById.get(latestRun.userMessageId);
  if (latestMessage === undefined || idleCompactionOf(latestMessage) !== undefined) return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the next turn, so it must still be this session.
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId
  )
    return null;
  const usage = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  const compactionPoint = usage?.autoCompactThreshold ?? usage?.maxTokens;
  const nearCompaction =
    NATIVE_COMPACTION_DRIVERS.has(providerThread.driver) &&
    usage !== undefined &&
    compactionPoint != null &&
    usage.usedTokens >= compactionPoint - BOT_DREAMING_HEADROOM_TOKENS;
  if (serverBotPromptKind(latestMessage) === "dreaming") {
    // A dream that followed a provider compaction leaves the context small, so it is not
    // compacted again.
    return nearCompaction ? { kind: "compact_after_dream", runId: latestRun.id } : null;
  }
  // Turn start records a failed compaction when there is nothing to compact yet.
  const compactedRunIds = new Set(
    options.recentTurnItems.flatMap((item) =>
      item.type === "compaction" && item.status === "completed" && item.runId !== null
        ? [item.runId]
        : [],
    ),
  );
  const latestMaintenanceIndex = startedRuns.findIndex(isMaintenanceRun);
  const compactedSinceMaintenance = startedRuns
    .slice(0, latestMaintenanceIndex === -1 ? startedRuns.length : latestMaintenanceIndex)
    .some((run) => compactedRunIds.has(run.id));
  if (!nearCompaction && !compactedSinceMaintenance) return null;
  return {
    kind: "dream",
    runId: latestRun.id,
    startMs: DateTime.toEpochMillis(latestRun.completedAt) + BOT_DREAMING_IDLE_DELAY_MS,
  };
}
