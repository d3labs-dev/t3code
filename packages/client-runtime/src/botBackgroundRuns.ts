import type { MessageId, RunId } from "@t3tools/contracts";
import { isBotHelpMessage, isBotNoReplyMessage, isBotWorkWake } from "@t3tools/shared/botPrompts";

import { parseBotHandoffMessage } from "./botHandoffMessage.ts";

type BotRunMessage = Parameters<typeof parseBotHandoffMessage>[0] & {
  readonly id: MessageId;
  readonly role: string;
  readonly runId: RunId | null;
  readonly streaming: boolean;
};

/** A peer's help brief, which stays in the helper's chat as a "From" card after its run hides. */
export function isBotHelpBrief(message: Omit<BotRunMessage, "runId" | "streaming">): boolean {
  return isBotHelpMessage(message) && parseBotHandoffMessage(message)?.kind === "from_bot";
}

/**
 * A mention or work wake the Bot answered quietly leaves the Bot's chat once its run ends, and so
 * does any run on a help task, which the requester reports. A run that also carries someone's
 * message is a conversation.
 */
export function botBackgroundRuns(
  messagesInOrder: Iterable<BotRunMessage>,
  isLiveRun: (runId: RunId) => boolean,
): ReadonlySet<RunId> {
  const conversationRunIds = new Set<RunId>();
  const quietWakeRunIds = new Set<RunId>();
  const helpRunIds = new Set<RunId>();
  const lastReplyByRun = new Map<RunId, BotRunMessage>();
  for (const message of messagesInOrder) {
    const runId = message.runId;
    if (runId === null) continue;
    if (message.role === "assistant") lastReplyByRun.set(runId, message);
    if (message.role !== "user") continue;
    if (isBotHelpMessage(message)) helpRunIds.add(runId);
    else if (parseBotHandoffMessage(message)?.kind === "mention" || isBotWorkWake(message)) {
      quietWakeRunIds.add(runId);
    } else conversationRunIds.add(runId);
  }
  const backgroundRunIds = new Set(
    [...helpRunIds].filter((runId) => !conversationRunIds.has(runId) && !isLiveRun(runId)),
  );
  for (const runId of quietWakeRunIds) {
    if (conversationRunIds.has(runId)) continue;
    const reply = lastReplyByRun.get(runId);
    if (
      reply !== undefined &&
      !isLiveRun(runId) &&
      !reply.streaming &&
      isBotNoReplyMessage(reply.text)
    ) {
      backgroundRunIds.add(runId);
    }
  }
  return backgroundRunIds;
}
