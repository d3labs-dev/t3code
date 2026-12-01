import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId } from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT, buildBotSessionHandoffPrompt } from "@t3tools/shared/botDreaming";
import { BOT_SCOUT_PROMPT } from "@t3tools/shared/botProactive";

import { at } from "./BotDreaming.testFixtures.ts";
import { recentBotRounds } from "./BotSessionHandoff.ts";

type Status = "completed" | "failed" | "cancelled" | "interrupted" | "running";

interface Turn {
  readonly prompt: string;
  readonly replies?: ReadonlyArray<string>;
  readonly status?: Status;
  readonly sentByServer?: boolean;
  readonly steers?: ReadonlyArray<string>;
  readonly streamingReply?: string;
}

function thread(turns: ReadonlyArray<Turn>) {
  const runs = turns.map((turn, index) => ({
    id: RunId.make(`run-${index + 1}`),
    ordinal: index + 1,
    status: turn.status ?? "completed",
    userMessageId: MessageId.make(`prompt-${index + 1}`),
  }));
  let clock = 0;
  const message = (
    id: string,
    runId: RunId,
    role: "user" | "assistant",
    text: string,
    extra: { readonly sentByServer?: boolean; readonly streaming?: boolean } = {},
  ) => ({
    id: MessageId.make(id),
    runId,
    role,
    text,
    attachments: [],
    streaming: extra.streaming ?? false,
    createdAt: at(clock++ * 1_000),
    ...(role === "assistant" || extra.sentByServer === true
      ? { createdBy: "agent" as const, creationSource: "server" as const }
      : { createdBy: "user" as const, creationSource: "web" as const }),
  });
  const messages = turns.flatMap((turn, index) => {
    const run = runs[index]!;
    return [
      message(
        run.userMessageId,
        run.id,
        "user",
        turn.prompt,
        turn.sentByServer === undefined ? {} : { sentByServer: turn.sentByServer },
      ),
      ...(turn.steers ?? []).map((steer, steerIndex) =>
        message(`steer-${index}-${steerIndex}`, run.id, "user", steer),
      ),
      ...(turn.replies ?? ["Done."]).map((reply, replyIndex) =>
        message(`reply-${index}-${replyIndex}`, run.id, "assistant", reply),
      ),
      ...(turn.streamingReply === undefined
        ? []
        : [
            message(`streaming-${index}`, run.id, "assistant", turn.streamingReply, {
              streaming: true,
            }),
          ]),
    ];
  });
  // Out of order on purpose: rounds follow run ordinals and createdAt, not array order.
  return { runs: runs.toReversed(), messages: messages.toReversed() };
}

describe("recentBotRounds", () => {
  it("keeps the last N answered exchanges, oldest first, with the final reply", () => {
    const { runs, messages } = thread([
      { prompt: "First" },
      { prompt: "Second", replies: ["Looking…", "Second answer"] },
      { prompt: "Third", replies: ["Third answer"] },
      { prompt: "Fourth", replies: ["Fourth answer"] },
    ]);
    expect(recentBotRounds(runs, messages, 3, 4_000)).toEqual([
      { message: "Second", reply: "Second answer" },
      { message: "Third", reply: "Third answer" },
      { message: "Fourth", reply: "Fourth answer" },
    ]);
  });

  it("skips server prompts, /compact, quiet replies and runs that did not complete", () => {
    const { runs, messages } = thread([
      { prompt: "Ship the release", replies: ["Shipped."] },
      { prompt: BOT_DREAMING_PROMPT, sentByServer: true, replies: ["Updated NOW.md."] },
      { prompt: buildBotSessionHandoffPrompt([]), sentByServer: true, replies: ["NO_REPLY"] },
      { prompt: BOT_SCOUT_PROMPT, sentByServer: true, replies: ["- CI is red."] },
      { prompt: "/compact", replies: ["Compacted."] },
      {
        prompt: "[Mention from the user in thread: Fix login (thread-7).]\n\nFYI",
        sentByServer: true,
        replies: ["NO_REPLY"],
      },
      { prompt: "Are you there?", replies: ["`NO_REPLY`"] },
      { prompt: "Failed", status: "failed", replies: ["Partial"] },
      { prompt: "Cancelled", status: "cancelled", replies: ["Partial"] },
      { prompt: "Interrupted", status: "interrupted", replies: ["Partial"] },
      { prompt: "Running", status: "running", replies: ["Partial"] },
      { prompt: "Unanswered", replies: [] },
      { prompt: "Still streaming", replies: [], streamingReply: "Half a" },
    ]);
    expect(recentBotRounds(runs, messages, 3, 4_000)).toEqual([
      { message: "Ship the release", reply: "Shipped." },
    ]);
  });

  it("keeps a peer Bot's message and a person's words steered into a server prompt", () => {
    const fromBot = "[From Bot: Lukas (lukas). Weigh it.]\n\nCan you review PR 12?";
    const { runs, messages } = thread([
      { prompt: fromBot, sentByServer: true, replies: ["Reviewed, two nits."] },
      {
        prompt: BOT_DREAMING_PROMPT,
        sentByServer: true,
        steers: ["Wait, did CI pass?"],
        replies: ["Yes, CI passed."],
      },
    ]);
    expect(recentBotRounds(runs, messages, 3, 4_000)).toEqual([
      { message: fromBot, reply: "Reviewed, two nits." },
      { message: "Wait, did CI pass?", reply: "Yes, CI passed." },
    ]);
  });

  it("caps each side with a visible marker", () => {
    const { runs, messages } = thread([{ prompt: "a".repeat(30), replies: ["b".repeat(12)] }]);
    expect(recentBotRounds(runs, messages, 3, 10)).toEqual([
      {
        message: `${"a".repeat(10)}\n[… 20 more characters cut]`,
        reply: `${"b".repeat(10)}\n[… 2 more characters cut]`,
      },
    ]);
  });
});

describe("buildBotSessionHandoffPrompt", () => {
  it("carries the rounds for continuity and ends in NO_REPLY", () => {
    const prompt = buildBotSessionHandoffPrompt([
      { message: "Ship the release", reply: "Shipped." },
    ]);
    expect(prompt.startsWith("[Bot session handoff]")).toBe(true);
    expect(prompt).toContain("SOUL.md, NOW.md and MEMORY.md");
    expect(prompt).toContain("do not act on them again");
    expect(prompt).toContain("<message>\nShip the release\n</message>");
    expect(prompt).toContain("<your-reply>\nShipped.\n</your-reply>");
    expect(prompt.endsWith("Reply with exactly NO_REPLY.")).toBe(true);
    expect(buildBotSessionHandoffPrompt([])).not.toContain("<recent-exchanges>");
  });
});
