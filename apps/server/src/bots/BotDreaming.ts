import { type BotRecord, isCompactionCommandMessage } from "@t3tools/contracts";
import { serverBotPromptKind } from "@t3tools/shared/botProactive";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { IdleCompactionRecords } from "../orchestration-v2/IdleCompaction.ts";
import {
  BOT_SESSION_HANDOFF_DELAY_MS,
  BOT_SESSION_HANDOFF_THRESHOLD_TOKENS,
} from "./BotSessionHandoff.ts";

export const BOT_DREAMING_MIN_TOKENS = 80_000;
export const BOT_DREAMING_FALLBACK_TURNS = 16;
// No driver compacts after a dream, so the context stays large and tokens alone would re-dream every idle spell.
export const BOT_DREAMING_COOLDOWN_TURNS = 12;
// Quiet time after the last turn before a dream, on every driver. Claude's 5-minute prompt cache is
// cold by then, which costs one cache write per dream; dreaming mid-conversation costs more.
export const BOT_DREAMING_IDLE_DELAY_MS = 15 * 60_000;

export type BotDreamingRecords = IdleCompactionRecords;
type BotDreamingRun = BotDreamingRecords["runs"][number];

export type BotDreamingAction =
  | { readonly kind: "dream"; readonly runId: BotDreamingRun["id"]; readonly startMs: number }
  | { readonly kind: "handoff_after_dream"; readonly runId: BotDreamingRun["id"] };

/**
 * What an idle Bot thread should do next. Past the handoff threshold it consolidates its memory
 * files right away, then continues in a fresh session. Below it, it consolidates once the thread
 * has been quiet for the idle delay. Otherwise nothing.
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
  options: { readonly hasPendingBotExchanges: boolean },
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
    options.hasPendingBotExchanges ||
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
  const isMaintenanceRun = (run: BotDreamingRun) => {
    const message = messageById.get(run.userMessageId);
    if (message === undefined) return false;
    const kind = serverBotPromptKind(message);
    return isCompactionCommandMessage(message) || kind === "dreaming" || kind === "sessionHandoff";
  };
  const latestMessage = messageById.get(latestRun.userMessageId);
  if (latestMessage === undefined || isCompactionCommandMessage(latestMessage)) return null;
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
  const usedTokens =
    providerTurns
      .filter(
        (turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined,
      )
      .map((turn) => turn.tokenUsage!)
      .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0]
      ?.usedTokens ?? 0;
  const handoffDue = usedTokens >= BOT_SESSION_HANDOFF_THRESHOLD_TOKENS;
  const latestKind = serverBotPromptKind(latestMessage);
  // The fresh session already starts from the consolidated files, so nothing follows a handoff.
  if (latestKind === "sessionHandoff") return null;
  if (latestKind === "dreaming") {
    return handoffDue ? { kind: "handoff_after_dream", runId: latestRun.id } : null;
  }
  const completedMs = DateTime.toEpochMillis(latestRun.completedAt);
  if (handoffDue) {
    return {
      kind: "dream",
      runId: latestRun.id,
      startMs: completedMs + BOT_SESSION_HANDOFF_DELAY_MS,
    };
  }
  const largeContext = usedTokens >= BOT_DREAMING_MIN_TOKENS;
  const lastMaintenanceIndex = startedRuns.findIndex(isMaintenanceRun);
  const turnsSinceMaintenance = (
    lastMaintenanceIndex === -1 ? startedRuns : startedRuns.slice(0, lastMaintenanceIndex)
  ).filter((run) => run.status === "completed").length;
  const due =
    providerThread.driver === "claudeAgent"
      ? largeContext
      : largeContext || turnsSinceMaintenance >= BOT_DREAMING_FALLBACK_TURNS;
  if (!due || (lastMaintenanceIndex !== -1 && turnsSinceMaintenance < BOT_DREAMING_COOLDOWN_TURNS))
    return null;
  return { kind: "dream", runId: latestRun.id, startMs: completedMs + BOT_DREAMING_IDLE_DELAY_MS };
}
