import { isCompactionCommandMessage } from "@t3tools/contracts/orchestrationV2";

export const BOT_NO_REPLY_TOKEN = "NO_REPLY";
export const BOT_NO_REPLY_LEADING_MARKS = "`*_\"'";
export const BOT_NO_REPLY_TRAILING_MARKS = "`*_\"'.!";
const NO_REPLY_MARKS = new RegExp(
  `^[${BOT_NO_REPLY_LEADING_MARKS}\\s]+|[${BOT_NO_REPLY_TRAILING_MARKS}\\s]+$`,
  "g",
);
/** Starts the notice the server posts in a Bot's thread when a person mentions the Bot. */
export const BOT_MENTION_NOTICE_PREFIX = "[Mention from the user in thread:";

/** Message id prefixes of the server's wakes about a Bot's work; the Bot's reply is the update. */
export const BOT_WORK_WAKE_PREFIX = {
  outcome: "bot-wake:",
  reask: "bot-reask:",
  taskUpdate: "bot-task-update:",
} as const;

/** A wake the server sent a Bot about its work, which the Bot's chat hides behind its reply. */
export function isBotWorkWake(message: {
  readonly id: string;
  readonly role: string;
  readonly createdBy?: string | undefined;
}): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    Object.values(BOT_WORK_WAKE_PREFIX).some((prefix) => message.id.startsWith(prefix))
  );
}

/** Prefixes every message that serves a help task, so the helper's turns on it stay quiet. */
export const BOT_HELP_MESSAGE_PREFIX = "bot-help:";

/**
 * A help brief, or a wake about work done for one. The helper's run on it is the requester's to
 * report: its chat hides it once it ends, and the thread shell (so unread, notifications and push)
 * leaves it out. ProjectionStore's shell SQL mirrors this; change them together.
 */
export function isBotHelpMessage(message: {
  readonly id: string;
  readonly role: string;
  readonly createdBy?: string | undefined;
}): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.id.startsWith(BOT_HELP_MESSAGE_PREFIX)
  );
}

type PromptMessage = {
  readonly role: string;
  readonly text: string;
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
};

/** A mention notice the server posted, as opposed to someone typing its header. */
export function isBotMentionNotice(message: PromptMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "agent" &&
    message.creationSource === "server" &&
    message.text.trimStart().startsWith(BOT_MENTION_NOTICE_PREFIX)
  );
}

/**
 * A Bot reply that stays quiet: empty, or NO_REPLY wrapped in markdown marks.
 * ProjectionStore's unread SQL mirrors this; change both together.
 */
export function isBotNoReplyMessage(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "" || trimmed.replace(NO_REPLY_MARKS, "").toUpperCase() === BOT_NO_REPLY_TOKEN;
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
