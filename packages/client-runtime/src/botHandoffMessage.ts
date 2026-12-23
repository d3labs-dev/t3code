import { ThreadId } from "@t3tools/contracts/baseSchemas";

export type BotHandoffMessage =
  | {
      readonly kind: "from_bot";
      readonly botName: string;
      readonly botSlug: string;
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
];
const MENTION_HEADER =
  /^\[Mention from the user in thread: (.+) \(([^()]+)\)\.[^\]]*\]\r?\n\r?\n([\s\S]*)$/;

/** Parses the Bot-to-Bot, task and mention envelopes written by BotService. */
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

export function botHandoffPreviewLine(body: string): string {
  const first = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
  return first ?? "";
}
