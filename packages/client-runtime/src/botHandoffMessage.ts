import { ThreadId } from "@t3tools/contracts";
import { isBotNoReplyMessage } from "@t3tools/shared/botProactive";

export type BotHandoffMessage =
  | {
      readonly kind: "from_bot";
      readonly botName: string;
      readonly botSlug: string;
      readonly body: string;
    }
  | {
      readonly kind: "bot_reply";
      readonly botName: string;
      readonly botSlug: string;
      readonly status: string;
      readonly body: string;
    }
  | {
      readonly kind: "coding_thread_update";
      readonly title: string;
      readonly threadId: ThreadId;
      readonly status: string;
      readonly body: string;
    }
  | {
      readonly kind: "mention";
      readonly title: string;
      readonly threadId: ThreadId;
      readonly body: string;
    };

/** A message this Bot sent a peer with `bot_message`. */
export interface BotSentMessage {
  readonly kind: "to_bot";
  readonly botSlug: string;
  readonly body: string;
}

/** What a peer card shows: a message that reached this Bot, or one it sent. */
export type BotPeerMessage = BotHandoffMessage | BotSentMessage;

const FROM_BOT_HEADERS = [
  /^\[From Bot: (?<name>.+) \((?<slug>[a-z0-9-]+)\)\]\r?\n\r?\n(?<body>[\s\S]*)$/,
  /^\[Task from Bot: (?<name>.+) \((?<slug>[a-z0-9-]+)\), task [^\]]+\]\r?\n\r?\n(?<body>[\s\S]*)$/,
  // Stored before Bots kept tasks; the oldest also carry ", hop N/M" after the slug.
  /^\[From Bot: (?<name>.+) \((?<slug>[a-z0-9-]+)\)(?:, hop \d+\/\d+)?\.[^\]]*\]\r?\n\r?\n(?<body>[\s\S]*)$/,
];
const BOT_REPLY_HEADERS = [
  /^\[Task update from Bot: (?<name>.+) \((?<slug>[a-z0-9-]+)\), task [^\]]+?, status: (?<status>[^\]]+)\]\r?\n\r?\n(?<body>[\s\S]*)$/,
  /^\[Bot reply from (?<name>.+) \((?<slug>[a-z0-9-]+)\), status: (?<status>[^\]]+)\]\r?\n\r?\n(?<body>[\s\S]*)$/,
];
const CODING_THREAD_HEADER =
  /^\[Coding thread update: (.+) \(([^()]+)\), status: ([^\]]+)\]\r?\n\r?\n([\s\S]*)$/;
const MENTION_HEADER =
  /^\[Mention from the user in thread: (.+) \(([^()]+)\)\.[^\]]*\]\r?\n\r?\n([\s\S]*)$/;

/** Parses Bot-to-Bot, task, coding-thread and mention envelopes written by BotService. */
export function parseBotHandoffMessage(message: {
  readonly createdBy?: string | undefined;
  readonly text: string;
}): BotHandoffMessage | null {
  if (message.createdBy !== "agent") return null;
  const text = message.text;

  for (const header of FROM_BOT_HEADERS) {
    const groups = header.exec(text)?.groups;
    if (groups !== undefined) {
      return {
        kind: "from_bot",
        botName: groups.name!.trim(),
        botSlug: groups.slug!,
        body: groups.body!.trim(),
      };
    }
  }

  for (const header of BOT_REPLY_HEADERS) {
    const groups = header.exec(text)?.groups;
    if (groups !== undefined) {
      return {
        kind: "bot_reply",
        botName: groups.name!.trim(),
        botSlug: groups.slug!,
        status: groups.status!.trim(),
        body: groups.body!.trim(),
      };
    }
  }

  const codingUpdate = CODING_THREAD_HEADER.exec(text);
  if (codingUpdate !== null) {
    const rawThreadId = codingUpdate[2]!.trim();
    if (rawThreadId === "") return null;
    return {
      kind: "coding_thread_update",
      title: codingUpdate[1]!.trim(),
      threadId: ThreadId.make(rawThreadId),
      status: codingUpdate[3]!.trim(),
      body: codingUpdate[4]!.trim(),
    };
  }

  const mention = MENTION_HEADER.exec(text);
  if (mention !== null) {
    const rawThreadId = mention[2]!.trim();
    if (rawThreadId === "") return null;
    return {
      kind: "mention",
      title: mention[1]!.trim(),
      threadId: ThreadId.make(rawThreadId),
      body: mention[3]!.trim(),
    };
  }

  return null;
}

/** The server no longer delivers a peer's quiet reply, but threads from before still hold some. */
export function isQuietBotReply(message: Parameters<typeof parseBotHandoffMessage>[0]): boolean {
  const handoff = parseBotHandoffMessage(message);
  return (
    handoff?.kind === "bot_reply" &&
    handoff.status === "completed" &&
    isBotNoReplyMessage(handoff.body)
  );
}

export function botHandoffPreviewLine(body: string): string {
  const first = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
  return first ?? "";
}

const BOT_HANDOFF_STATUS_LABELS: Readonly<Record<string, string>> = {
  completed: "Completed",
  waiting: "Needs input",
  blocked: "Blocked",
  failed: "Failed",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
};

/** The status worth showing beside a handoff; a peer Bot's completed or direct reply needs none. */
export function botHandoffStatusLabel(handoff: BotPeerMessage): string | null {
  if (handoff.kind === "from_bot" || handoff.kind === "mention" || handoff.kind === "to_bot") {
    return null;
  }
  if (
    handoff.kind === "bot_reply" &&
    (handoff.status === "completed" || handoff.status === "replied" || handoff.status === "done")
  ) {
    return null;
  }
  return BOT_HANDOFF_STATUS_LABELS[handoff.status] ?? handoff.status;
}
