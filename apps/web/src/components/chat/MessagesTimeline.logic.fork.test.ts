import {
  MessageId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { waitingCards } from "@t3tools/client-runtime/state/thread-requests";
import { BOT_MENTION_NOTICE_PREFIX } from "@t3tools/shared/botPrompts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";

const MENTION_NOTICE = `${BOT_MENTION_NOTICE_PREFIX} Plan (t1). This is a notice, not a task.]\n\nFYI.`;

describe("v2 run and attempt history", () => {
  it("hides a quietly answered mention run except its errors", () => {
    const at = "2026-01-01T00:00:00Z";
    const chatRun = RunId.make("chat");
    const mentionRun = RunId.make("mention");
    const message = (
      id: string,
      role: "user" | "assistant",
      runId: RunId,
      text = id,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role,
        text,
        runId,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at,
        updatedAt: at,
        streaming: false,
      },
    });
    const work = (id: string, tone: "tool" | "error"): TimelineEntry => ({
      id,
      kind: "work",
      createdAt: at,
      entry: {
        id,
        createdAt: at,
        runId: mentionRun,
        label: id,
        tone,
        itemType: tone === "error" ? "error" : "file_change",
      },
    });
    const rows = (timelineEntries: ReadonlyArray<TimelineEntry>) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        toolCallVisibility: "zen",
      }).map((row) => row.id);
    const chat = [message("user", "user", chatRun), message("final", "assistant", chatRun)];
    const mention = [
      message("mention", "user", mentionRun, MENTION_NOTICE),
      work("edit-memory", "tool"),
      message("no-reply", "assistant", mentionRun, "NO_REPLY"),
    ];

    expect(rows([...chat, ...mention])).toEqual(["user", "final"]);
    expect(rows([...chat, ...mention, work("mention-error", "error")])).toEqual([
      "user",
      "final",
      "mention-error",
    ]);
  });
  it("keeps link and secret cards raised in a quietly answered mention run", () => {
    const at = "2026-01-01T00:00:00Z";
    const chatRun = RunId.make("chat");
    const mentionRun = RunId.make("mention");
    const message = (
      id: string,
      role: "user" | "assistant",
      runId: RunId,
      text = id,
    ): TimelineEntry => ({
      id,
      kind: "message",
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role,
        text,
        runId,
        createdBy: "agent",
        creationSource: "server",
        createdAt: at,
        updatedAt: at,
        streaming: false,
      },
    });
    const card = (
      id: string,
      type: "link_request" | "secret_request",
      status: "waiting" | "completed",
    ): TimelineEntry => ({
      id,
      kind: "event",
      createdAt: at,
      projectedItem: { item: { type, status, runId: mentionRun } } as never,
    });
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message("user", "user", chatRun),
        message("final", "assistant", chatRun),
        message("mention", "user", mentionRun, MENTION_NOTICE),
        {
          id: "edit-memory",
          kind: "work",
          createdAt: at,
          entry: {
            id: "edit-memory",
            createdAt: at,
            runId: mentionRun,
            label: "edit-memory",
            tone: "tool",
            itemType: "file_change",
          },
        },
        card("link-pending", "link_request", "waiting"),
        card("link-answered", "link_request", "completed"),
        card("secret-answered", "secret_request", "completed"),
        message("no-reply", "assistant", mentionRun, "NO_REPLY"),
      ],
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      toolCallVisibility: "zen",
    }).map((row) => row.id);

    expect(rows).toEqual(["user", "final", "link-pending", "link-answered", "secret-answered"]);
  });
  it("reads a Bot thread as a DM: peer cards stay out of folds, NO_REPLY never shows", () => {
    const [userRun, peerRun, quietRun, stoppedRun] = [
      RunId.make("user"),
      RunId.make("peer"),
      RunId.make("quiet"),
      RunId.make("stopped"),
    ];
    const source = makeStreamingTimelineFixture().visibleTurnItems[0]!;
    const item = (id: string, runId: RunId, second: number, fields: object) => {
      const at = DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
      const ids = { id: TurnItemId.make(id), messageId: MessageId.make(id), runId };
      const overrides = { ...ids, startedAt: at, updatedAt: at, ...fields };
      return { ...source, item: { ...source.item, ...overrides } as OrchestrationV2TurnItem };
    };
    const say = (id: string, runId: RunId, second: number, text: string) =>
      item(id, runId, second, {
        text,
        ...(text.startsWith("[") ? { createdBy: "agent" } : { type: "assistant_message" }),
      });
    const read = (id: string, runId: RunId, second: number) =>
      item(id, runId, second, { type: "command_execution", input: "cat NOW.md", output: "" });
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        item("ask", userRun, 0, {}),
        read("check", userRun, 1),
        say("answer", userRun, 2, "Navani is on it."),
        say("peer-wake", peerRun, 10, "[From Bot: Navani (navani), hop 1/6.]\n\nTriage done."),
        item("now-write", peerRun, 11, { type: "file_change", fileName: "/bots/kelsier/NOW.md" }),
        item("sent", peerRun, 12, {
          type: "dynamic_tool",
          toolName: "mcp__t3-code__bot_message",
          input: { to: "navani", message: "Merged.\nDetails in the PR." },
        }),
        item("link", peerRun, 13, { type: "link_request", reason: "VPS" }),
        say("peer-reply", peerRun, 15, "Triage is done; the merge is your call."),
        say("quiet-wake", quietRun, 20, "[From Bot: Navani (navani), hop 2/6.]\n\nThanks."),
        read("quiet-read", quietRun, 21),
        say("quiet-reply", quietRun, 22, "NO_REPLY"),
        say("stopped-wake", stoppedRun, 30, "[From Bot: Navani (navani), hop 3/6.]\n\nPing."),
        read("stopped-read", stoppedRun, 31),
        say("stopped-reply", stoppedRun, 32, "NO_REPLY"),
        item("stop", stoppedRun, 33, { type: "run_interrupt_result", message: "Stopped" }),
        say(
          "mention",
          RunId.make("mention"),
          40,
          "[Mention from the user in thread: Plan (t1).]\n\nFYI.",
        ),
        say("mention-reply", RunId.make("mention"), 41, "NO_REPLY"),
      ].map((projected, position) => ({ ...projected, position })),
      optimisticMessages: [],
    });
    const shown = (expanded: ReadonlyArray<RunId> = []) =>
      deriveMessagesTimelineRows({
        timelineEntries,
        expandedRunIds: new Set(expanded),
        isWorking: false,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
        botThread: true,
      })
        .flatMap((row) =>
          row.kind === "turn-fold"
            ? [row.label]
            : row.kind === "work"
              ? row.groupedEntries.map((entry) => entry.id)
              : row.kind === "sent-message"
                ? [`${row.id} to ${row.toBotSlug}`]
                : [row.id],
        )
        .join(" | ");

    expect(shown()).toBe(
      "ask | Worked for 2s | answer | peer-wake | Worked for 5s | sent to navani | link | peer-reply | quiet-wake | Worked for 1s | stopped-wake | stopped-read | stop",
    );
    expect(shown([peerRun, quietRun])).toContain(
      "peer-wake | Worked for 5s | now-write | sent to navani | link | peer-reply | quiet-wake | Worked for 1s | quiet-read | stopped-wake",
    );
    expect(shown([peerRun, quietRun, stoppedRun])).not.toMatch(/quiet-reply|stopped-reply/);
  });
  it("shows a card tool's call as its card alone, and keeps the row of a call that failed", () => {
    const source = makeStreamingTimelineFixture().visibleTurnItems[0]!;
    const call = (
      id: string,
      toolName: string,
      status: string,
      { input = {}, output }: { input?: object; output?: unknown } = {},
    ) => ({
      ...source,
      item: {
        ...source.item,
        id: TurnItemId.make(id),
        type: "dynamic_tool",
        toolName,
        input,
        status,
        ...(output === undefined ? {} : { output }),
      } as OrchestrationV2TurnItem,
    });
    const refusal = { isError: true, content: [{ type: "text", text: "Declined." }] };
    const entryIds = (calls: ReadonlyArray<ReturnType<typeof call>>) =>
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: calls.map((projected, position) => ({ ...projected, position })),
        optimisticMessages: [],
      }).map((entry) => (entry.kind === "sent-message" ? `${entry.id} card` : entry.id));
    const peerMessage = { to: "navani", message: "Merged." };

    expect(
      entryIds([
        call("asking", "mcp__t3-code__bot_create", "running"),
        call("asking-antigravity", "mcp_t3-code_bot_create", "running"),
        call("secret", "mcp__t3-code__request_secret", "completed"),
        call("question", "mcp__t3-code__ask_user", "waiting"),
        call("answered", "t3-code-thread_abc_ask_user", "completed"),
        call("listed", "mcp__t3-code__bot_list", "completed"),
      ]),
    ).toEqual(["listed"]);
    expect(
      entryIds([
        call("refused", "t3-code.bot_create", "failed"),
        call("unasked", "mcp__t3-code__ask_user", "failed"),
        call("pasted", "mcp__t3-code__request_secret", "completed", { input: { value: "s3cret" } }),
      ]),
    ).toEqual(["refused", "unasked", "pasted"]);
    expect(
      entryIds([
        call("created", "mcp__t3-code__bot_create", "completed"),
        call("declined", "mcp__t3-code__bot_create", "completed", { output: refusal }),
        call("sending", "mcp__t3-code__bot_message", "running", { input: peerMessage }),
        call("unsent", "mcp__t3-code__bot_message", "failed", { input: peerMessage }),
        call("truncated", "mcp__t3-code__bot_message", "completed", {
          input: { summary: "Merged.", truncated: true },
        }),
      ]),
    ).toEqual(["declined", "sending card", "unsent", "truncated"]);
  });
});

describe("linked timeline resources", () => {
  const runId = RunId.make("resource-run");
  const event = (id: string, type: "subagent" | "thread_created", eventRunId = runId) => ({
    id,
    kind: "event" as const,
    createdAt: "2026-09-08T10:00:02Z",
    projectedItem: { item: { id, type, runId: eventRunId } } as OrchestrationV2ProjectedTurnItem,
  });
  const common = { isWorking: false, turnDiffSummaries: [], supportsConversationRollback: false };

  it("shows a waiting card above the composer, then back in the timeline where it was asked", () => {
    const at = "2026-09-08T10:00:03Z";
    const requestId = RuntimeRequestId.make("ask");
    const card: Extract<TimelineEntry, { kind: "event" }> = {
      ...event("card", "thread_created"),
      projectedItem: {
        item: { id: "card", type: "card_request", runId, requestId },
        visibility: "local",
      } as OrchestrationV2ProjectedTurnItem,
    };
    const later = (id: string): TimelineEntry => ({
      kind: "message",
      id,
      createdAt: at,
      message: {
        id: MessageId.make(id),
        role: "user",
        runId: null,
        text: id,
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    });
    const place = (pendingRequestIds: ReadonlySet<RuntimeRequestId>) => ({
      composer: waitingCards([card.projectedItem], pendingRequestIds)[0]?.item.id ?? null,
      timeline: deriveMessagesTimelineRows({
        ...common,
        timelineEntries: [card, later("first"), later("second")],
        pendingRequestIds,
      }).map((row) => row.id),
    });

    expect(place(new Set([requestId]))).toEqual({
      composer: "card",
      timeline: ["first", "second"],
    });
    expect(place(new Set())).toEqual({ composer: null, timeline: ["card", "first", "second"] });
  });
});
