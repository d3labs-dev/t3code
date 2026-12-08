import { EnvironmentId, ThreadId } from "@t3tools/contracts";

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
      /** Where the coding thread runs; null when it runs in the Bot's own environment. */
      readonly environmentId: EnvironmentId | null;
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
];
const TASK_UPDATE_HEADER =
  /^\[Task update from Bot: (?<name>.+) \((?<slug>[a-z0-9-]+)\), task [^\]]+?, status: (?<status>[^\]]+)\]\r?\n\r?\n(?<body>[\s\S]*)$/;
const CODING_THREAD_HEADER =
  /^\[Coding thread update: (.+) \(([^()]+)\), status: ([^\]]+)\]\r?\n\r?\n([\s\S]*)$/;
const LINKED_THREAD_REF = /^(?<threadId>.+?) in environment (?<environmentId>.+)$/;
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

  const update = TASK_UPDATE_HEADER.exec(text)?.groups;
  if (update !== undefined) {
    return {
      kind: "bot_reply",
      botName: update.name!.trim(),
      botSlug: update.slug!,
      status: update.status!.trim(),
      body: update.body!.trim(),
    };
  }

  const codingUpdate = CODING_THREAD_HEADER.exec(text);
  if (codingUpdate !== null) {
    const rawRef = codingUpdate[2]!.trim();
    const linked = LINKED_THREAD_REF.exec(rawRef)?.groups;
    const rawThreadId = (linked?.threadId ?? rawRef).trim();
    const rawEnvironmentId = linked?.environmentId?.trim() ?? "";
    if (rawThreadId === "") return null;
    return {
      kind: "coding_thread_update",
      title: codingUpdate[1]!.trim(),
      threadId: ThreadId.make(rawThreadId),
      environmentId: rawEnvironmentId === "" ? null : EnvironmentId.make(rawEnvironmentId),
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

/** The status worth showing beside a handoff; a task a peer Bot finished needs none. */
export function botHandoffStatusLabel(handoff: BotPeerMessage): string | null {
  if (handoff.kind === "from_bot" || handoff.kind === "mention" || handoff.kind === "to_bot") {
    return null;
  }
  if (handoff.kind === "bot_reply" && handoff.status === "done") return null;
  return BOT_HANDOFF_STATUS_LABELS[handoff.status] ?? handoff.status;
}
