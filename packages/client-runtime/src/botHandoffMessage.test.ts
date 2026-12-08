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
        text: "[From Bot: Kelsier (kelsier)]\n\nHello",
      }),
    ).toBeNull();
  });

  it("parses coding-thread updates and mentions", () => {
    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Coding thread update: git status (mcp:abc-123), status: completed]\n\nWorking tree is clean.\n\nBranch is main.",
      }),
    ).toEqual({
      kind: "coding_thread_update",
      title: "git status",
      threadId: "mcp:abc-123",
      environmentId: null,
      status: "completed",
      body: "Working tree is clean.\n\nBranch is main.",
    });

    expect(
      parseBotHandoffMessage({
        createdBy: "agent",
        text: "[Coding thread update: Prado: review UI wording (PR A) (mcp:launch:1b6c in environment efe74989-224a), status: completed]\n\nOpened PR #12.",
      }),
    ).toEqual({
      kind: "coding_thread_update",
      title: "Prado: review UI wording (PR A)",
      threadId: "mcp:launch:1b6c",
      environmentId: "efe74989-224a",
      status: "completed",
      body: "Opened PR #12.",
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
      environmentId: null,
      body: "",
    } as const;
    expect(botHandoffStatusLabel({ ...reply, status: "done" })).toBeNull();
    expect(botHandoffStatusLabel({ ...reply, status: "blocked" })).toBe("Blocked");
    expect(botHandoffStatusLabel({ ...reply, status: "waiting" })).toBe("Needs input");
    expect(botHandoffStatusLabel({ ...update, status: "completed" })).toBe("Completed");
    expect(botHandoffStatusLabel({ ...update, status: "paused" })).toBe("paused");
  });
});
