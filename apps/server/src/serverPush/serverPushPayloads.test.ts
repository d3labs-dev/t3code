import { RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { BotId } from "@t3tools/contracts/bot";
import type {
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  deliveryForDevice,
  failureDetail,
  fitPushData,
  makeAggregateState,
  redactedFirstLine,
  replySummary,
  requestDetail,
  type ThreadAlert,
} from "./serverPushPayloads.ts";

const nowMs = Date.parse("2026-09-29T12:00:00.000Z");
const minutesAgo = (minutes: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(nowMs - minutes * 60_000));

const allOn: RelayAgentAwarenessPreferences = {
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

function threadState(
  threadId: string,
  phase: RelayAgentActivityState["phase"],
  updatedAt = minutesAgo(0),
): RelayAgentActivityState {
  return {
    environmentId: "env" as RelayAgentActivityState["environmentId"],
    threadId: threadId as RelayAgentActivityState["threadId"],
    projectTitle: "T3 Code",
    threadTitle: `Task ${threadId}`,
    modelTitle: "gpt-5.4",
    phase,
    headline: phase,
    updatedAt,
    deepLink: `/threads/env/${threadId}`,
  };
}

const botSays = (detail: string): ThreadAlert => ({
  detail,
  bot: { id: BotId.make("bot"), avatar: null },
});

function deliver(input: {
  readonly before: ReadonlyArray<RelayAgentActivityState> | null;
  readonly after: ReadonlyArray<RelayAgentActivityState>;
  readonly changed: RelayAgentActivityState | null;
  readonly preferences?: RelayAgentAwarenessPreferences;
  readonly threadAlerts?: ReadonlyMap<string, ThreadAlert>;
}) {
  return deliveryForDevice({
    deviceId: "device",
    userId: "server-push",
    preferences: input.preferences ?? allOn,
    previousAggregate:
      input.before === null ? null : makeAggregateState({ states: input.before, nowMs }),
    aggregate: makeAggregateState({ states: input.after, nowMs }),
    changedState: input.changed,
    nowMs,
    ...(input.threadAlerts === undefined ? {} : { threadAlerts: input.threadAlerts }),
  });
}

describe("deliveryForDevice", () => {
  it("alerts once when a running thread starts waiting for approval", () => {
    const running = threadState("a", "running");
    const waiting = threadState("a", "waiting_for_approval");

    const first = deliver({ before: [running], after: [waiting], changed: waiting });
    expect(first?.data).toMatchObject({
      t3_kind: "agent_activity",
      device_id: "device",
      user_id: "server-push",
      alert_title: "Task a",
      alert_body: "Approval: T3 Code",
      alert_path: "/threads/env/a",
      active: "true",
      activity_chip: "Review",
    });

    const repeat = deliver({ before: [waiting], after: [waiting], changed: waiting });
    expect(repeat?.data.alert_id).toBeUndefined();
    expect(repeat?.data.active).toBe("true");
  });

  it("groups threads that need attention at the same time", () => {
    const before = [threadState("a", "running"), threadState("b", "running")];
    const after = [threadState("a", "waiting_for_input"), threadState("b", "waiting_for_approval")];

    const delivery = deliver({ before, after, changed: after[0]! });
    expect(delivery?.data.alert_title).toBe("2 agents need attention");
    expect(delivery?.data.alert_body).toBe("Task a, Task b");
  });

  it("alerts for a fresh completion but not one older than two minutes", () => {
    const running = threadState("a", "running", minutesAgo(10));
    const done = threadState("a", "completed");
    expect(deliver({ before: [running], after: [done], changed: done })?.data).toMatchObject({
      alert_body: "Done: T3 Code",
      active: "false",
      activity_title: "Agent work completed",
    });

    const late = threadState("a", "completed", minutesAgo(3));
    expect(deliver({ before: [running], after: [late], changed: late })?.data.alert_id).toBe(
      undefined,
    );
  });

  it("lets a Bot speak its detail, and leads a thread's detail with its project", () => {
    const running = threadState("a", "running");
    const done = threadState("a", "completed");
    const bodyFor = (alert: ThreadAlert, state = done) =>
      deliver({
        before: [running],
        after: [state],
        changed: state,
        threadAlerts: new Map([["a", alert]]),
      })?.data.alert_body;

    expect(bodyFor(botSays("Shipped it."))).toBe("Shipped it.");
    expect(bodyFor({ detail: "Shipped it.", bot: null })).toBe("T3 Code · Shipped it.");
    expect(bodyFor({ detail: null, bot: null })).toBe("Done: T3 Code");

    const long = bodyFor(botSays(`Shipped it to staging and production. ${"word ".repeat(40)}`));
    expect(Array.from(long!).length).toBeLessThanOrEqual(90);
    expect(long).toMatch(/^Shipped it to staging and production\. (word )+word…$/);
    expect(Array.from(bodyFor(botSays("🚀".repeat(200)))!)).toHaveLength(90);
  });

  it("offers Mark as read on a Bot's alerts except an approval", () => {
    const running = threadState("a", "running");
    const markReadFor = (state: RelayAgentActivityState, bot: ThreadAlert["bot"]) =>
      deliver({
        before: [running],
        after: [state],
        changed: state,
        threadAlerts: new Map([["a", { detail: "Ready?", bot }]]),
      })?.data.alert_mark_read;
    const botAlert = botSays("Ready?").bot;

    expect(markReadFor(threadState("a", "completed"), botAlert)).toBe("1");
    expect(markReadFor(threadState("a", "waiting_for_input"), botAlert)).toBe("1");
    expect(markReadFor(threadState("a", "waiting_for_approval"), botAlert)).toBeUndefined();
    expect(markReadFor(threadState("a", "completed"), null)).toBeUndefined();
  });

  it("cuts a long thread title at a word break", () => {
    const state = {
      ...threadState("a", "completed"),
      threadTitle: "FanLink leads rework (port from v1) and cleanup",
    };
    expect(
      deliver({ before: [threadState("a", "running")], after: [state], changed: state })?.data
        .alert_title,
    ).toBe("FanLink leads rework (port from v1) and…");
  });

  it("alerts again when a waiting thread asks its next question", () => {
    const first = threadState("a", "waiting_for_input", minutesAgo(1));
    const next = threadState("a", "waiting_for_input");
    expect(deliver({ before: [first], after: [next], changed: next })?.data.alert_id).toBeDefined();
    expect(
      deliver({ before: [next], after: [next], changed: next })?.data.alert_id,
    ).toBeUndefined();
  });

  it("counts finished and failed threads apart in a grouped alert", () => {
    const before = [threadState("a", "running"), threadState("b", "running")];
    const titleFor = (phases: ReadonlyArray<RelayAgentActivityState["phase"]>) => {
      const after = phases.map((phase, index) => threadState(["a", "b"][index]!, phase));
      return deliver({ before, after, changed: after[0]! })?.data.alert_title;
    };
    expect(titleFor(["completed", "failed"])).toBe("1 finished, 1 failed");
    expect(titleFor(["completed", "completed"])).toBe("2 agents finished");
    expect(titleFor(["failed", "failed"])).toBe("2 agents failed");
  });

  it("honors the phone's per-phase and notification switches", () => {
    const running = threadState("a", "running");
    const failed = threadState("a", "failed");
    expect(
      deliver({
        before: [running],
        after: [failed],
        changed: failed,
        preferences: { ...allOn, notifyOnFailure: false },
      })?.data.alert_id,
    ).toBeUndefined();
    expect(
      deliver({
        before: [running],
        after: [failed],
        changed: failed,
        preferences: { ...allOn, notificationsEnabled: false },
      })?.data,
    ).toMatchObject({ active: "false", activity_expires_at: "0" });
  });

  it("alerts from the thread state alone before the phone has a card", () => {
    const waiting = threadState("a", "waiting_for_input");
    expect(deliver({ before: null, after: [waiting], changed: waiting })?.data.alert_body).toBe(
      "Input: T3 Code",
    );
  });

  it("stays silent when the phone has nothing to show or clear", () => {
    expect(deliver({ before: null, after: [], changed: null })).toBeNull();
    expect(
      deliver({
        before: null,
        after: [threadState("a", "running")],
        changed: threadState("a", "running"),
        preferences: { ...allOn, liveActivitiesEnabled: false },
      }),
    ).toBeNull();
  });

  it("clears a delivered card once the last thread goes away", () => {
    const delivery = deliver({ before: [threadState("a", "running")], after: [], changed: null });
    expect(delivery?.data).toMatchObject({ active: "false", activity_expires_at: "0" });
    expect(delivery?.baseline).toBeNull();
  });

  it("stamps the recipient hash the phone's native handler accepts", () => {
    const running = threadState("a", "running");
    const delivery = deliveryForDevice({
      deviceId: "device",
      userId: "user",
      preferences: allOn,
      previousAggregate: null,
      aggregate: makeAggregateState({ states: [running], nowMs }),
      changedState: running,
      nowMs,
    });
    // The pair and hash from AgentNotificationsTest.kt, which the phone checks against.
    expect(delivery?.data.user_hash).toBe(
      "60a4ea94a99303630c40fff23f4de5c06a8f978289a3889f31edfac3b89f85d7",
    );
  });

  it("gives each thread one alert the phone replaces turn after turn", () => {
    const alertFor = (state: RelayAgentActivityState) =>
      deliver({ before: null, after: [state], changed: state })?.data;
    const firstTurn = alertFor(threadState("a", "completed", minutesAgo(1)));
    const secondTurn = alertFor(threadState("a", "completed"));
    const otherThread = alertFor(threadState("b", "completed"));

    expect(firstTurn?.alert_group).toBe(JSON.stringify(["env", "a"]));
    expect(secondTurn?.alert_group).toBe(firstTurn?.alert_group);
    expect(secondTurn?.alert_id).not.toBe(firstTurn?.alert_id);
    expect(otherThread?.alert_group).toBe(JSON.stringify(["env", "b"]));
  });

  it("sends completions to the Updates channel and everything else to Needs you", () => {
    const channelFor = (phase: RelayAgentActivityState["phase"]) => {
      const state = threadState("a", phase);
      return deliver({ before: [threadState("a", "running")], after: [state], changed: state })
        ?.data.alert_channel;
    };
    expect(channelFor("completed")).toBe("agent-updates");
    expect(channelFor("failed")).toBe("agent-needs-you");
    expect(channelFor("waiting_for_approval")).toBe("agent-needs-you");
    expect(channelFor("waiting_for_input")).toBe("agent-needs-you");

    const running = [threadState("a", "running"), threadState("b", "running")];
    const finished = (phases: ReadonlyArray<RelayAgentActivityState["phase"]>) =>
      deliver({
        before: running,
        after: phases.map((phase, index) => threadState(["a", "b"][index]!, phase)),
        changed: threadState("a", phases[0]!),
      })?.data.alert_channel;
    expect(finished(["completed", "completed"])).toBe("agent-updates");
    expect(finished(["completed", "failed"])).toBe("agent-needs-you");
  });
});

describe("alert text", () => {
  it("sums up a reply as its opening prose, without code, tables or headings", () => {
    expect(
      replySummary(
        [
          "## Summary",
          "Ported **14** lead queries; see [the PR](https://example.com/pr).",
          "",
          "| File | Change |",
          "| --- | --- |",
          "",
          "More detail nobody reads on a lock screen.",
        ].join("\n"),
      ),
    ).toBe("Ported 14 lead queries; see the PR.");
    expect(
      replySummary(
        [
          "```ts",
          "const secret = 1;",
          "```",
          "Done:",
          "",
          "- All `12` tests pass",
          "- [x] Docs updated",
        ].join("\n"),
      ),
    ).toBe("Done: All 12 tests pass; Docs updated");
    expect(replySummary("```\nonly code\n```")).toBeNull();
  });

  it("names the usage limit's reset, and keeps secrets and paths out of an error", () => {
    expect(
      failureDetail(
        {
          lastError: "Individual quota reached.",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: "2026-09-29T16:00:00.000Z",
        },
        nowMs,
        "UTC",
      ),
    ).toBe("Usage limit reached, resets 4:00 PM");
    expect(
      redactedFirstLine(
        "Error: git fetch failed in /home/diego/Work/secret-client/repo with token=ghp_abcdefghijklmnop (Bearer abc.def)\n    at fetchRemote (/app/x.ts:1:1)",
      ),
    ).toBe("git fetch failed in repo with token=[redacted] (Bearer [redacted]");
    expect(
      failureDetail(
        { lastError: null, lastErrorClass: "transport_error", usageLimitResetAt: null },
        nowMs,
      ),
    ).toBe("Failed: Lost the connection to the provider");
  });

  it("says what an approval asks", () => {
    const base = {
      id: TurnItemId.make("item"),
      threadId: ThreadId.make("a"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "waiting" as const,
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: DateTime.makeUnsafe(nowMs),
      type: "approval_request" as const,
      requestId: RuntimeRequestId.make("request"),
    };
    expect(
      requestDetail({ ...base, requestKind: "command", prompt: "pnpm db:migrate\n--force" }),
    ).toBe("Approve: pnpm db:migrate");
    expect(requestDetail({ ...base, requestKind: "command" })).toBeNull();
  });
});

describe("makeAggregateState", () => {
  it("drops running rows after two hours and keeps recent finishes beside live work", () => {
    const aggregate = makeAggregateState({
      states: [
        threadState("stuck", "running", minutesAgo(121)),
        threadState("live", "running"),
        threadState("done", "completed", minutesAgo(5)),
        threadState("old", "completed", minutesAgo(16)),
      ],
      nowMs,
    });
    expect(aggregate?.activeCount).toBe(1);
    expect(aggregate?.activities.map((row) => row.threadId)).toEqual(["live", "done"]);
  });
});

describe("fitPushData", () => {
  it("shortens the longest texts until the payload fits Expo's budget", () => {
    const data = fitPushData({
      t3_kind: "agent_activity",
      alert_title: "🙂".repeat(2_000),
      activity_line_0: `Working\t${"x".repeat(2_000)}\tProject`,
    });
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBeLessThanOrEqual(3_500);
    expect(data.t3_kind).toBe("agent_activity");
    expect(data.activity_line_0?.split("\t")).toHaveLength(3);
    expect(data.alert_title?.endsWith("…")).toBe(true);
  });
});
