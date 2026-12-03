import { isCompactionCommandMessage } from "@t3tools/contracts";
import * as Record from "effect/Record";

/** Server, web and mobile match these prefixes to keep the server's own Bot prompts out of Bot chats. */
export const SERVER_BOT_PROMPT_PREFIXES = {
  dreaming: "[Bot memory consolidation]",
} as const;
export const BOT_NO_REPLY_TOKEN = "NO_REPLY";
/** Starts the notice the server posts in a Bot's thread when a person mentions the Bot. */
export const BOT_MENTION_NOTICE_PREFIX = "[Mention from the user in thread:";

type PromptMessage = {
  readonly role: string;
  readonly text: string;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
};

const isServerPrompt = (message: PromptMessage) =>
  message.role === "user" && message.createdBy === "agent" && message.creationSource === "server";

/** Which prompt the server itself sent, as opposed to someone typing its prefix. */
export function serverBotPromptKind(
  message: PromptMessage,
): keyof typeof SERVER_BOT_PROMPT_PREFIXES | null {
  if (!isServerPrompt(message)) return null;
  const text = message.text.trimStart();
  return (
    Record.toEntries(SERVER_BOT_PROMPT_PREFIXES).find(([, prefix]) =>
      text.startsWith(prefix),
    )?.[0] ?? null
  );
}

/** A mention notice the server posted, as opposed to someone typing its header. */
export function isBotMentionNotice(message: PromptMessage): boolean {
  return isServerPrompt(message) && message.text.trimStart().startsWith(BOT_MENTION_NOTICE_PREFIX);
}

/**
 * A Bot reply that stays quiet: empty, or NO_REPLY wrapped in markdown marks.
 * ProjectionStore's shell SQL mirrors this; change both together.
 */
export function isBotNoReplyMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed === "" ||
    trimmed.replace(/^[`*_"'\s]+|[`*_"'.!\s]+$/g, "").toUpperCase() === BOT_NO_REPLY_TOKEN
  );
}

export function isBotNoReplyAnswer(message: {
  readonly role: string;
  readonly text: string;
}): boolean {
  return message.role === "assistant" && isBotNoReplyMessage(message.text);
}

type InputMessage = Omit<Parameters<typeof isCompactionCommandMessage>[0], "role"> & {
  readonly senderThreadId?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
};

/** A person typed it: not a Bot, the server, a schedule or a compaction. */
export function isHumanInput(message: InputMessage): boolean {
  return (
    message.createdBy === "user" &&
    message.senderThreadId === undefined &&
    message.scheduledTaskId === undefined &&
    !isCompactionCommandMessage({ role: "user", ...message })
  );
}
