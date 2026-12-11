import { describe, expect, it } from "vite-plus/test";

import { botHandoffPreviewLine, parseBotHandoffMessage } from "./botHandoffMessage.ts";

describe("parseBotHandoffMessage", () => {
  it("ignores human-authored messages even when they look like handoff envelopes", () => {
    expect(
      parseBotHandoffMessage({
        createdBy: "user",
        text: "[From Bot: Kelsier (kelsier)]\n\nHello",
      }),
    ).toBeNull();
  });

  it("parses mentions", () => {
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

  it("parses the task briefs and messages Bots send now", () => {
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
  });

  it("extracts the first non-empty preview line", () => {
    expect(botHandoffPreviewLine("\n\n  First line  \nSecond line")).toBe("First line");
    expect(botHandoffPreviewLine("   ")).toBe("");
  });
});
