import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  ThreadCaptain,
} from "@t3tools/contracts/orchestrationV2";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import { selectCaptainConversation } from "../state/captain.ts";

/** Marks a message as sent by voice mode. The server then asks the agent to answer for the ear. */
export const voiceMessageContext = (
  context: OrchestrationMessageContext | undefined,
): OrchestrationMessageContext => ({ version: 1, records: [], ...context, voiceMode: true });

/** A finished message of the agent, as Read Aloud reads it. */
export type VoiceMessage = {
  readonly runId: RunId | null;
  readonly readId: string;
  readonly markdown: string;
};

/**
 * The agent's finished messages in the thread as its chat shows them, oldest first: a captain's are
 * what it sent the user. `readId` names one to Read Aloud by its message id, or its tool item's id
 * for a sent message.
 */
export function voiceMessages(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  captain: ThreadCaptain | null | undefined,
  readId: (id: string) => string,
): ReadonlyArray<VoiceMessage> {
  return selectCaptainConversation(rows, captain).flatMap(({ item }) => {
    if (item.type === "assistant_message") {
      return !item.streaming && item.text.trim() !== ""
        ? [{ runId: item.runId, readId: readId(item.messageId), markdown: item.text }]
        : [];
    }
    const sent =
      item.type === "dynamic_tool" && item.status === "completed"
        ? sentMessageFromToolItem(item)
        : undefined;
    return sent === undefined
      ? []
      : [{ runId: item.runId, readId: readId(item.id), markdown: sent }];
  });
}

/**
 * The run's last message, or null when it wrote none. Undefined while the thread's own record
 * still shows the run at work: its status elsewhere can arrive before its last message does.
 */
export function voiceReply(
  messages: ReadonlyArray<VoiceMessage>,
  runs: ReadonlyArray<Pick<OrchestrationV2ThreadProjection["runs"][number], "id" | "status">>,
  runId: string,
): VoiceMessage | null | undefined {
  if (runs.find((run) => run.id === runId)?.status !== "completed") return undefined;
  return messages.findLast((message) => message.runId === runId) ?? null;
}
