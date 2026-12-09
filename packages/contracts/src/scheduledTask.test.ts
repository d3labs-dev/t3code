import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ScheduledTaskSchedule, ScheduledTaskUpsertSchedule } from "./scheduledTask.ts";
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("accepts a one-time run only with an offset", () => {
    for (const runAt of ["2026-11-03T09:00Z", "2026-11-03T09:00:00.000-08:00"]) {
      expect(decodeUpsertSchedule({ type: "once", runAt })).toEqual({ type: "once", runAt });
    }
    for (const runAt of [
      "2026-11-03T09:00",
      "2026-13-03T09:00Z",
      "2026-02-30T09:00Z",
      "9999-12-31T23:30-01:00",
      "0000-01-01T00:00+00:01",
      "tomorrow",
    ]) {
      expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
    }
  });
});

it.each(["literal", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);

// Fork-only tests stay below so upstream syncs merge cleanly.
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);

describe("MCP event schedules", () => {
  const schedule = { type: "mcp_event", server: "executor", event: "whatsapp.message.received" };

  it("takes scalar event arguments, and none when omitted on save", () => {
    expect(decodeUpsertSchedule(schedule)).toEqual(schedule);
    const filtered = { ...schedule, arguments: { chatType: "group", limit: 3, muted: false } };
    expect(decodeUpsertSchedule(filtered)).toEqual(filtered);
    expect(decodeSchedule(filtered)).toEqual(filtered);
    expect(() => decodeSchedule(schedule)).toThrow();
    expect(() => decodeUpsertSchedule({ ...schedule, arguments: { chat: { id: "x" } } })).toThrow();
    expect(() => decodeUpsertSchedule({ ...schedule, server: " " })).toThrow();
  });
});
