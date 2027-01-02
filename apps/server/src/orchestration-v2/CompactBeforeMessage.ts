import { compactBeforeSendTokens } from "@t3tools/client-runtime/state/context-window";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** False for a continuation, which resumes a cut-off run that the apps' Resume never compacts. */
const canFollowCompaction = (command: MessageDispatch): boolean => {
  return (
    // A buffered wake drains a turn its provider already produced.
    command.creationSource !== "provider" &&
    command.idleCompaction === undefined &&
    command.freshContext !== true &&
    command.steerFollowUpOfRunId === undefined &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.manualContinuationOfRunId === undefined
  );
};

/**
 * Whether the server decides on compacting before this message. The apps decide for a person's
 * messages.
 */
export const serverMayCompactBefore = (command: MessageDispatch): boolean =>
  (command.createdBy === "agent" || command.scheduledTaskId !== undefined) &&
  canFollowCompaction(command);

/**
 * Claude records a conversation's prompt and tools until it compacts, so the conversation of a Bot
 * from before Bots were captains keeps the old ones, where `delegate_task` is missing.
 */
export const isBotFirstMessageAsCaptain = (
  { thread, runs }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  command: MessageDispatch,
): boolean => {
  if (thread.captain?.bot !== true) return false;
  const promotedAtMs = Date.parse(thread.captain.promotedAt);
  const starts = runs.flatMap(({ startedAt }) =>
    startedAt === null ? [] : [DateTime.toEpochMillis(startedAt)],
  );
  return (
    starts.length > 0 &&
    starts.every((startedAtMs) => startedAtMs < promotedAtMs) &&
    canFollowCompaction(command) &&
    !isCompactionCommandMessage({ ...command, role: "user" })
  );
};

/** The compaction added for a message names it, so a failed one can let that message run. */
export const compactionMessageIdFor = (messageId: MessageId) =>
  MessageId.make(`compact-before:${messageId}`);

/** The apps' "When you return" rule, read from the store for a message into an idle thread. */
export const compactsBeforeMessage = Effect.fn("CompactBeforeMessage.compactsBeforeMessage")(
  function* (input: {
    readonly store: Pick<ProjectionStoreV2Shape, "getThreadRecords" | "getThreadProjection">;
    readonly command: Pick<MessageDispatch, "threadId" | "text">;
    readonly selection: ModelSelection;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: ServerSettings;
  }) {
    const { threadId, text } = input.command;
    const records = yield* input.store.getThreadRecords(
      threadId,
      [
        "runs",
        "attempts",
        "providerThreads",
        "providerTurns",
        "runtimeRequests",
        "contextTransfers",
        "turnItems",
      ],
      { turnItemTypes: ["user_message", "compaction"] },
    );
    // Until a fork runs, its conversation is only the rows it inherits.
    const visibleTurnItems =
      records.thread.forkedFrom?.type === "run" && records.runs.length === 0
        ? (yield* input.store.getThreadProjection(threadId)).visibleTurnItems
        : records.turnItems
            .filter(
              createOrchestrationV2TurnItemVisibility({ ...records, items: records.turnItems }),
            )
            .map((item, position) => ({
              position,
              visibility: "local" as const,
              sourceThreadId: item.threadId,
              sourceItemId: item.id,
              item,
            }));
    return (
      compactBeforeSendTokens({
        projection: { ...records, visibleTurnItems },
        visibleTurnItems,
        selection: input.selection,
        providers: input.providers,
        settings: input.settings,
        text,
        threadIdle: !records.runs.some((run) => run.status === "queued"),
        now: DateTime.formatIso(yield* DateTime.now),
      }) !== null
    );
  },
  // A thread its own first message creates is not stored yet and has nothing to compact.
  Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(false) }),
);
