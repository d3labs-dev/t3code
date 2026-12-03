import type { MessageId, RunId } from "@t3tools/contracts";
import { isBotNoReplyMessage, serverBotPromptKind } from "@t3tools/shared/botProactive";

import { parseBotHandoffMessage } from "./botHandoffMessage.ts";

type BotRunMessage = Parameters<typeof serverBotPromptKind>[0] & {
  readonly id: MessageId;
  readonly runId: RunId | null;
  readonly streaming: boolean;
};

/**
 * Bot memory consolidations run in the background, out of the Bot's chat. A run that also carries
 * someone's message is a conversation. A mention the Bot answered quietly leaves the chat once its
 * run ends.
 */
export function botBackgroundRuns(
  messagesInOrder: Iterable<BotRunMessage>,
  isLiveRun: (runId: RunId) => boolean,
): ReadonlySet<RunId> {
  const backgroundRunIds = new Set<RunId>();
  const conversationRunIds = new Set<RunId>();
  const quietWakeRunIds = new Set<RunId>();
  const lastReplyByRun = new Map<RunId, BotRunMessage>();
  for (const message of messagesInOrder) {
    const runId = message.runId;
    if (runId === null) continue;
    if (message.role === "assistant") lastReplyByRun.set(runId, message);
    if (message.role !== "user") continue;
    const promptKind = serverBotPromptKind(message);
    if (promptKind === "dreaming") backgroundRunIds.add(runId);
    else if (parseBotHandoffMessage(message)?.kind === "mention") {
      quietWakeRunIds.add(runId);
    } else conversationRunIds.add(runId);
  }
  for (const runId of conversationRunIds) {
    backgroundRunIds.delete(runId);
    quietWakeRunIds.delete(runId);
  }
  for (const runId of quietWakeRunIds) {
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
