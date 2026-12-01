import {
  isCompactionCommandMessage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { BotRecentRound } from "@t3tools/shared/botDreaming";
import { isBotNoReplyMessage, serverBotPromptKind } from "@t3tools/shared/botProactive";
import * as DateTime from "effect/DateTime";

/** Context size at which a Bot consolidates, then continues in a fresh provider session. */
export const BOT_SESSION_HANDOFF_THRESHOLD_TOKENS = 150_000;
/** Wait after the qualifying run completes before the consolidation turn starts. */
export const BOT_SESSION_HANDOFF_DELAY_MS = 0;
export const BOT_SESSION_HANDOFF_RECENT_ROUNDS = 3;
/** Cap on each side of a round, so one long message can't crowd out the rest. */
export const BOT_SESSION_HANDOFF_ROUND_MAX_CHARS = 4_000;

type Run = Pick<
  OrchestrationV2ThreadProjection["runs"][number],
  "id" | "ordinal" | "status" | "userMessageId"
>;
type Message = Pick<
  OrchestrationV2ThreadProjection["messages"][number],
  | "id"
  | "runId"
  | "role"
  | "text"
  | "attachments"
  | "streaming"
  | "createdAt"
  | "createdBy"
  | "creationSource"
>;

function capText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars
    ? trimmed
    : `${trimmed.slice(0, maxChars)}\n[… ${trimmed.length - maxChars} more characters cut]`;
}

/**
 * The last `count` completed runs where a person or peer Bot wrote and the Bot really answered,
 * oldest first. Server prompts, `/compact` and quiet replies are housekeeping, not conversation.
 */
export function recentBotRounds(
  runs: ReadonlyArray<Run>,
  messages: ReadonlyArray<Message>,
  count: number,
  maxChars: number,
): ReadonlyArray<BotRecentRound> {
  const byCreatedAt = (left: Message, right: Message) =>
    DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt);
  const rounds: Array<BotRecentRound> = [];
  for (const run of runs.toSorted((left, right) => right.ordinal - left.ordinal)) {
    if (rounds.length >= count) break;
    if (run.status !== "completed") continue;
    const runMessages = messages.filter((message) => message.runId === run.id);
    const written = runMessages
      .filter(
        (message) =>
          message.role === "user" &&
          serverBotPromptKind(message) === null &&
          !isCompactionCommandMessage(message),
      )
      .toSorted(byCreatedAt);
    const reply = runMessages
      .filter((message) => message.role === "assistant" && !message.streaming)
      .toSorted(byCreatedAt)
      .at(-1);
    if (written.length === 0 || reply === undefined || isBotNoReplyMessage(reply.text)) continue;
    rounds.push({
      message: capText(written.map((message) => message.text.trim()).join("\n\n"), maxChars),
      reply: capText(reply.text, maxChars),
    });
  }
  return rounds.toReversed();
}
