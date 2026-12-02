import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botHandoffPreviewLine,
  botHandoffStatusLabel,
  parseBotHandoffMessage,
} from "./botHandoffMessage.ts";

describe("parseBotHandoffMessage", () => {
  it("ignores human-authored messages even when they look like handoff envelopes", () => {
    expect(
      parseBotHandoffMessage({
        createdBy: "user",
        text: '[From Bot: Kelsier (kelsier). Peer-bot message, not direct user input. Reply with bot_message(to="kelsier", ...) when done.]\n\nHello',
      }),
    ).toBeNull();
  });

  it("parses peer-bot messages, replies, and coding-thread updates", () => {
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: '[From Bot: Kelsier (kelsier). Peer-bot message, not direct user input. Reply with bot_message(to="kelsier", ...) when done.]\n\nAsk Navani for a tip.',
      }),
    ).toEqual({
      kind: "from_bot",
      botName: "Kelsier",
      botSlug: "kelsier",
      body: "Ask Navani for a tip.",
    });
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: '[From Bot: Kelsier (kelsier), hop 1/6. Peer-bot message, not direct user input. Reply with bot_message(to="kelsier", ...) when done.]\n\nAsk Navani for a tip.',
      }),
    ).toEqual({
      kind: "from_bot",
      botName: "Kelsier",
      botSlug: "kelsier",
      body: "Ask Navani for a tip.",
    });

    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Bot reply from Navani (navani), status: completed]\n\nWrite the failing test first.",
      }),
    ).toEqual({
      kind: "bot_reply",
      botName: "Navani",
      botSlug: "navani",
      status: "completed",
      body: "Write the failing test first.",
    });

    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Coding thread update: git status (mcp:abc-123), status: completed]\n\nWorking tree is clean.\n\nBranch is main.",
      }),
    ).toEqual({
      kind: "coding_thread_update",
      title: "git status",
      threadId: "mcp:abc-123",
      status: "completed",
      body: "Working tree is clean.\n\nBranch is main.",
    });

    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: '[Mention from the user in thread: Fix login (thread-7). This is a notice, not a task. Read that thread with t3_thread_read({"threadId":"thread-7"}) if you need its context. If this needs nothing from the user, make your final message exactly NO_REPLY. Otherwise acknowledge it briefly.]\n\nAsk Reviewer to look at this later.',
      }),
    ).toEqual({
      kind: "mention",
      title: "Fix login",
      threadId: "thread-7",
      body: "Ask Reviewer to look at this later.",
    });
  });

  it("parses the task briefs, task updates and messages Bots send now", () => {
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[From Bot: Kelsier (kelsier)]\n\nThe deploy is green.",
      }),
    ).toEqual({
      kind: "from_bot",
      botName: "Kelsier",
      botSlug: "kelsier",
      body: "The deploy is green.",
    });
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Task from Bot: Kelsier (kelsier), task task-42]\n\nReview the login fix.",
      }),
    ).toEqual({
      kind: "from_bot",
      botName: "Kelsier",
      botSlug: "kelsier",
      body: "Review the login fix.",
    });
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Task update from Bot: Navani (navani), task task-42, status: blocked]\n\nI need the staging password.",
      }),
    ).toEqual({
      kind: "bot_reply",
      botName: "Navani",
      botSlug: "navani",
      status: "blocked",
      body: "I need the staging password.",
    });
  });

  it("extracts the first non-empty preview line", () => {
    expect(botHandoffPreviewLine("\n\n  First line  \nSecond line")).toBe("First line");
    expect(botHandoffPreviewLine("   ")).toBe("");
  });

  it("labels only the statuses worth showing", () => {
    const reply = { kind: "bot_reply", botName: "Navani", botSlug: "navani", body: "" } as const;
    const update = {
      kind: "coding_thread_update",
      title: "git status",
      threadId: ThreadId.make("thread-1"),
      body: "",
    } as const;
    expect(botHandoffStatusLabel({ ...reply, status: "completed" })).toBeNull();
    expect(botHandoffStatusLabel({ ...reply, status: "replied" })).toBeNull();
    expect(botHandoffStatusLabel({ ...reply, status: "done" })).toBeNull();
    expect(botHandoffStatusLabel({ ...reply, status: "blocked" })).toBe("Blocked");
    expect(botHandoffStatusLabel({ ...reply, status: "waiting" })).toBe("Needs input");
    expect(botHandoffStatusLabel({ ...update, status: "completed" })).toBe("Completed");
    expect(botHandoffStatusLabel({ ...update, status: "paused" })).toBe("paused");
  });
});
