import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { BOT_MENTION_NOTICE_PREFIX } from "@t3tools/shared/botPrompts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadFeed, deriveThreadFeedPresentation } from "./threadFeed.ts";

const threadId = ThreadId.make("thread-1");
const sourceThreadId = ThreadId.make("thread-source");
const runId = RunId.make("run-1");
const MENTION_NOTICE = `${BOT_MENTION_NOTICE_PREFIX} Plan (t1). This is a notice, not a task.]\n\nFYI.`;

function base(id: string, updatedAt: string, ordinal: number) {
  const timestamp = DateTime.makeUnsafe(updatedAt);
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
}

function projected(
  item: OrchestrationV2TurnItem,
  position: number,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility,
    sourceThreadId: visibility === "local" ? threadId : sourceThreadId,
    sourceItemId: item.id,
    item,
  };
}

function userMessage(updatedAt = "2026-06-20T00:00:01.000Z") {
  return {
    ...base("item-user", updatedAt, 0),
    type: "user_message" as const,
    messageId: MessageId.make("message-user"),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text: "Run checks",
    attachments: [],
  };
}

function command(updatedAt = "2026-06-20T00:00:02.000Z") {
  return {
    ...base("item-command", updatedAt, 1),
    type: "command_execution" as const,
    input: "vp check",
    output: "ok",
    exitCode: 0,
  };
}

function assistantMessage(updatedAt = "2026-06-20T00:00:03.000Z") {
  return {
    ...base("item-assistant", updatedAt, 2),
    type: "assistant_message" as const,
    messageId: MessageId.make("message-assistant"),
    text: "Done",
    streaming: false,
  };
}

describe("buildThreadFeed", () => {
  it("hides a quietly answered mention run except its errors", () => {
    const mentionRunId = RunId.make("mention-run");
    const mention: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...userMessage("2026-06-20T00:00:04.000Z"),
        id: TurnItemId.make("mention-notice"),
        runId: mentionRunId,
        messageId: MessageId.make("mention-notice"),
        createdBy: "agent",
        creationSource: "server",
        text: MENTION_NOTICE,
      },
      {
        ...command("2026-06-20T00:00:05.000Z"),
        id: TurnItemId.make("mention-read"),
        runId: mentionRunId,
      },
      {
        ...assistantMessage("2026-06-20T00:00:06.000Z"),
        id: TurnItemId.make("mention-reply"),
        runId: mentionRunId,
        messageId: MessageId.make("mention-reply"),
        text: "NO_REPLY",
      },
    ];
    const failure: OrchestrationV2TurnItem = {
      ...base("mention-failure", "2026-06-20T00:00:07.000Z", 3),
      runId: mentionRunId,
      type: "error",
      status: "failed",
      failure: { class: "provider_error", message: "Stopped.", code: null, retryable: false },
    };
    const feedIds = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
      buildThreadFeed(items.map((item, index) => projected(item, index))).flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem.item.id)
          : [entry.id],
      );
    const chat = [userMessage(), assistantMessage()];

    expect(feedIds([...chat, ...mention])).toEqual(["message-user", "message-assistant"]);
    expect(feedIds([...chat, ...mention, failure])).toEqual([
      "message-user",
      "message-assistant",
      "mention-failure",
    ]);
  });

  it("keeps the link, secret and feedback cards a quietly answered mention run raised", () => {
    const mentionRunId = RunId.make("mention-run");
    const mentionItem = (id: string, second: number, fields: object) =>
      ({
        ...base(id, `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`, second),
        runId: mentionRunId,
        ...fields,
      }) as OrchestrationV2TurnItem;
    const mention: ReadonlyArray<OrchestrationV2TurnItem> = [
      {
        ...userMessage("2026-06-20T00:00:04.000Z"),
        id: TurnItemId.make("mention-notice"),
        runId: mentionRunId,
        messageId: MessageId.make("mention-notice"),
        createdBy: "agent",
        creationSource: "server",
        text: MENTION_NOTICE,
      },
      {
        ...command("2026-06-20T00:00:05.000Z"),
        id: TurnItemId.make("mention-read"),
        runId: mentionRunId,
      },
      mentionItem("link-answered", 7, { type: "link_request", reason: "VPS" }),
      mentionItem("secret-answered", 8, { type: "secret_request", status: "completed" }),
      mentionItem("feedback-sent", 9, {
        type: "feedback_request",
        preview: { subject: "Sync drops edits" },
      }),
      {
        ...assistantMessage("2026-06-20T00:00:09.000Z"),
        id: TurnItemId.make("mention-reply"),
        runId: mentionRunId,
        messageId: MessageId.make("mention-reply"),
        text: "NO_REPLY",
      },
    ];
    const feedIds = buildThreadFeed(
      [userMessage(), assistantMessage(), ...mention].map((item, index) => projected(item, index)),
    ).flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.map((activity) => activity.projectedItem.item.id)
        : [entry.id],
    );

    expect(feedIds).toEqual([
      "message-user",
      "message-assistant",
      "link-answered",
      "secret-answered",
      "feedback-sent",
    ]);
  });

  it("reads a Bot thread as a DM: peer cards stay out of folds, NO_REPLY never shows", () => {
    const [peerRun, quietRun, stoppedRun] = [
      RunId.make("peer-run"),
      RunId.make("quiet-run"),
      RunId.make("stopped-run"),
    ];
    const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
    const item = (id: string, run: RunId, second: number, fields: object) =>
      ({ ...fields, ...base(id, at(second), second), runId: run }) as OrchestrationV2TurnItem;
    const say = (id: string, run: RunId, second: number, text: string) =>
      item(id, run, second, {
        ...(text.startsWith("[From")
          ? { ...userMessage(), createdBy: "agent" }
          : assistantMessage()),
        messageId: MessageId.make(id),
        text,
      });
    const read = (id: string, run: RunId, second: number) => item(id, run, second, command());
    const feed = buildThreadFeed(
      [
        userMessage(at(0)),
        read("check", runId, 1),
        say("answer", runId, 2, "Navani is on it."),
        say("peer-wake", peerRun, 10, "[From Bot: Navani (navani), hop 1/6.]\n\nTriage done."),
        item("now-write", peerRun, 11, { type: "file_change", fileName: "/bots/kelsier/NOW.md" }),
        item("sent", peerRun, 12, {
          type: "dynamic_tool",
          toolName: "mcp__t3-code__bot_message",
          input: { to: "navani", message: "Merged.\nDetails in the PR." },
        }),
        item("link", peerRun, 13, { type: "link_request", reason: "VPS" }),
        say("peer-reply", peerRun, 14, "Triage is done; the merge is your call."),
        say("quiet-wake", quietRun, 20, "[From Bot: Navani (navani), hop 2/6.]\n\nThanks."),
        read("quiet-read", quietRun, 21),
        say("quiet-reply", quietRun, 22, "NO_REPLY"),
        say("stopped-wake", stoppedRun, 30, "[From Bot: Navani (navani), hop 3/6.]\n\nPing."),
        read("stopped-read", stoppedRun, 31),
        say("stopped-reply", stoppedRun, 32, "NO_REPLY"),
        item("stop", stoppedRun, 33, { type: "run_interrupt_result", message: "Stopped" }),
      ].map((item, position) => projected(item, position)),
    );
    const shown = (expanded: ReadonlyArray<RunId> = []) => {
      const display = {
        toolCallVisibility: "showAll",
        revealedMessageId: null,
        botThread: true,
      } as const;
      return deriveThreadFeedPresentation(
        feed,
        null,
        new Set(expanded),
        new Set(),
        null,
        false,
        undefined,
        display,
      )
        .flatMap((row) =>
          row.type === "activity-group"
            ? row.activities.map((activity) => String(activity.projectedItem.item.id))
            : row.type === "run-fold"
              ? [row.label]
              : row.type === "message"
                ? [String(row.message.id)]
                : row.type === "sent-message"
                  ? [`sent to ${row.toBotSlug}`]
                  : [],
        )
        .join(" | ");
    };

    expect(shown()).toBe(
      "message-user | Worked for 2s | answer | peer-wake | Worked for 4s | sent to navani | link | peer-reply | quiet-wake | Worked for 1s | stopped-wake | stopped-read | stop",
    );
    expect(shown([peerRun, quietRun])).toContain(
      "peer-wake | Worked for 4s | now-write | sent to navani | link | peer-reply | quiet-wake | Worked for 1s | quiet-read | stopped-wake",
    );
    expect(shown([peerRun, quietRun, stoppedRun])).not.toMatch(/quiet-reply|stopped-reply/);
  });

  it("shows a card tool's call as its card alone, and keeps the row of a call that failed", () => {
    const call = (
      id: string,
      toolName: string,
      status: string,
      { input = {}, output }: { input?: object; output?: unknown } = {},
    ) =>
      ({
        ...base(id, "2026-06-20T00:00:01.000Z", 1),
        type: "dynamic_tool",
        toolName,
        input,
        status,
        ...(output === undefined ? {} : { output }),
      }) as OrchestrationV2TurnItem;
    const refusal = { isError: true, content: [{ type: "text", text: "Declined." }] };
    const shownCalls = (calls: ReadonlyArray<OrchestrationV2TurnItem>) =>
      buildThreadFeed(calls.map((item, position) => projected(item, position))).flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => String(activity.projectedItem.item.id))
          : entry.type === "sent-message"
            ? [`to ${entry.toBotSlug} card`]
            : [],
      );
    const peerMessage = { to: "navani", message: "Merged." };

    expect(
      shownCalls([
        call("asking", "mcp__t3-code__bot_create", "running"),
        call("asking-antigravity", "mcp_t3-code_bot_create", "running"),
        call("secret", "mcp__t3-code__request_secret", "completed"),
        call("question", "mcp__t3-code__ask_user", "waiting"),
        call("answered", "t3-code-thread_abc_ask_user", "completed"),
        call("listed", "mcp__t3-code__bot_list", "completed"),
      ]),
    ).toEqual(["listed"]);
    expect(
      shownCalls([
        call("refused", "t3-code.bot_create", "failed"),
        call("unasked", "mcp__t3-code__ask_user", "failed"),
        call("pasted", "mcp__t3-code__request_secret", "completed", { input: { value: "s3cret" } }),
      ]),
    ).toEqual(["refused", "unasked", "pasted"]);
    expect(
      shownCalls([
        call("created", "mcp__t3-code__bot_create", "completed"),
        call("declined", "mcp__t3-code__bot_create", "completed", { output: refusal }),
        call("sending", "mcp__t3-code__bot_message", "running", { input: peerMessage }),
        call("unsent", "mcp__t3-code__bot_message", "failed", { input: peerMessage }),
        call("truncated", "mcp__t3-code__bot_message", "completed", {
          input: { summary: "Merged.", truncated: true },
        }),
      ]),
    ).toEqual(["declined", "to navani card", "unsent", "truncated"]);
  });

  it("folds a settled turn that contains an answered approval into one row", () => {
    const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
    const step = (id: string, second: number, fields: object) =>
      ({ ...base(id, at(second), second), ...fields }) as OrchestrationV2TurnItem;
    const feed = buildThreadFeed(
      [
        userMessage(at(0)),
        step("read-a", 1, { type: "file_search", query: "a", results: [] }),
        step("read-b", 2, { type: "file_search", query: "b", results: [] }),
        step("approved", 3, { type: "approval_request", requestKind: "command" }),
        step("push", 4, command()),
        step("test", 5, command()),
        { ...assistantMessage(at(6)), id: TurnItemId.make("answer") },
      ].map((item, position) => projected(item, position)),
    );
    const rows = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null },
    ).map((row) =>
      row.type === "run-fold"
        ? row.label
        : row.type === "message"
          ? String(row.message.id)
          : row.type,
    );

    expect(rows).toEqual(["message-user", "Worked for 6s", "message-assistant"]);
  });
});
