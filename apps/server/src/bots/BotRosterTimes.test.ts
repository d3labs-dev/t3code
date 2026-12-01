import { MessageId, ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { erroredAt, isDelivery, latestWaitEnd, workingSince } from "./BotRosterTimes.ts";

const at = (minutes: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 26, 0, minutes));
const live = { type: "live" as const, providerSessionId: ProviderSessionId.make("session") };
const shell = {
  status: "running" as const,
  activityRunStartedAt: at(0),
  latestRunStartedAt: null,
  latestRunRequestedAt: null,
  latestRunCompletedAt: null,
};

describe("latestWaitEnd", () => {
  it("takes the latest answer to a request that blocked the Bot", () => {
    expect(
      latestWaitEnd([
        { status: "resolved", resolvedAt: at(5), responseCapability: live },
        { status: "dismissed", resolvedAt: at(9), responseCapability: live },
        { status: "resolved", resolvedAt: at(12), responseCapability: { type: "message" } },
        { status: "pending", resolvedAt: null, responseCapability: live },
      ]),
    ).toEqual(at(9));
    expect(latestWaitEnd([])).toBeNull();
  });
});

describe("workingSince", () => {
  it("restarts at the end of a wait inside the current work, not one before it", () => {
    expect(workingSince(shell, null)).toBe(DateTime.formatIso(at(0)));
    expect(workingSince(shell, at(7))).toBe(DateTime.formatIso(at(7)));
    expect(workingSince({ ...shell, activityRunStartedAt: at(10) }, at(7))).toBe(
      DateTime.formatIso(at(10)),
    );
  });

  it("falls back to the latest run's start for a run not yet counted as activity", () => {
    expect(
      workingSince({ ...shell, activityRunStartedAt: null, latestRunRequestedAt: at(3) }, null),
    ).toBe(DateTime.formatIso(at(3)));
  });
});

describe("erroredAt", () => {
  it("is the failed run's completion and null for any other ending", () => {
    expect(erroredAt({ ...shell, status: "failed", latestRunCompletedAt: at(4) })).toBe(
      DateTime.formatIso(at(4)),
    );
    expect(erroredAt({ ...shell, status: "completed", latestRunCompletedAt: at(4) })).toBeNull();
  });
});

describe("isDelivery", () => {
  const runId = RunId.make("run");
  const reply = (text: string, minutes: number, role: "assistant" | "user" = "assistant") => ({
    id: MessageId.make(`message:${minutes}`),
    threadId: ThreadId.make("thread"),
    runId,
    role,
    text,
    createdAt: at(minutes),
  });

  it.each([
    ["a real reply", [reply("Done.", 1)], true],
    ["NO_REPLY", [reply("NO_REPLY", 1)], false],
    ["NO_REPLY in marks", [reply("`NO_REPLY`.", 1)], false],
    ["a reply ending in NO_REPLY", [reply("Working on it.", 1), reply("NO_REPLY", 2)], false],
    ["NO_REPLY then a real reply", [reply("NO_REPLY", 1), reply("Found it.", 2)], true],
    ["no assistant message", [reply("Hello", 1, "user")], false],
  ] as const)("%s", (_, messages, expected) => {
    expect(isDelivery(runId, messages)).toBe(expected);
  });

  it("ignores another run's reply", () => {
    expect(isDelivery(RunId.make("other"), [reply("Done.", 1)])).toBe(false);
  });
});
