import { describe, expect, it } from "@effect/vitest";
import { NodeId, RunId, RuntimeRequestId } from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import * as DateTime from "effect/DateTime";

import { BOT_DREAMING_IDLE_DELAY_MS, botDreamingAction } from "./BotDreaming.ts";
import {
  at,
  type BotRunFixture,
  botRecords,
  NOW_MS,
  serverCompactRun,
  serverDreamRun,
} from "./BotDreaming.testFixtures.ts";

const activeBot = { archivedAt: null, muted: false };
const idle = { hasUnreadBotNews: false, recentTurnItems: [] };
const compactedIn = (
  runId: RunId,
  item: {
    readonly type: "compaction" | "command_execution";
    readonly status: "completed" | "failed";
  } = {
    type: "compaction",
    status: "completed",
  },
) => ({ ...idle, recentTurnItems: [{ ...item, runId }] });
const lastRunId = (records: ReturnType<typeof botRecords>) => records.runs.at(-1)!.id;
const smallContext = { usedTokens: 10_000 };

describe("botDreamingAction", () => {
  it.each([
    {
      point: "autoCompactThreshold",
      contextWindow: { maxTokens: 400_000, autoCompactThreshold: 367_000 },
      dreamsFrom: 317_000,
    },
    { point: "maxTokens", contextWindow: { maxTokens: 200_000 }, dreamsFrom: 150_000 },
  ])(
    "dreams on Claude after the idle delay once its context is 50K from $point",
    ({ contextWindow, dreamsFrom }) => {
      const near = botRecords({ contextWindow, usedTokens: dreamsFrom });
      expect(botDreamingAction(near, activeBot, idle)).toEqual({
        kind: "dream",
        runId: lastRunId(near),
        startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
      });
      expect(
        botDreamingAction(
          botRecords({ contextWindow, usedTokens: dreamsFrom - 1 }),
          activeBot,
          idle,
        ),
      ).toBeNull();
    },
  );

  it.each(["claudeAgent", "codex"])(
    "dreams on %s after a compaction since its last dream, even on a small context",
    (driver) => {
      const records = (runs: ReadonlyArray<BotRunFixture>) =>
        botRecords({ driver, ...smallContext, runs });
      const providerCompacted = records([
        { text: "Plan the release" },
        serverDreamRun,
        { text: "Draft the notes" },
        { text: "Ship it" },
      ]);
      expect(
        botDreamingAction(providerCompacted, activeBot, compactedIn(providerCompacted.runs[2]!.id)),
      ).toEqual({
        kind: "dream",
        runId: lastRunId(providerCompacted),
        startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
      });
      expect(botDreamingAction(providerCompacted, activeBot, idle)).toBeNull();
      for (const item of [
        { type: "compaction", status: "failed" },
        { type: "command_execution", status: "completed" },
      ] as const) {
        expect(
          botDreamingAction(
            providerCompacted,
            activeBot,
            compactedIn(providerCompacted.runs[2]!.id, item),
          ),
        ).toBeNull();
      }
      expect(
        botDreamingAction(providerCompacted, activeBot, compactedIn(providerCompacted.runs[0]!.id)),
      ).toBeNull();

      const typedCompact = records([serverDreamRun, { text: "/compact" }]);
      expect(
        botDreamingAction(typedCompact, activeBot, compactedIn(lastRunId(typedCompact))),
      ).toMatchObject({ kind: "dream" });
      const t3Compacted = records([serverDreamRun, serverCompactRun, { text: "Ship it" }]);
      expect(
        botDreamingAction(t3Compacted, activeBot, compactedIn(t3Compacted.runs[1]!.id)),
      ).toBeNull();
    },
  );

  it("never dreams on a driver that does not compact, however large its context", () => {
    const huge = botRecords({
      driver: "antigravity",
      usedTokens: 2_000_000,
      contextWindow: { maxTokens: 2_000_000 },
      runs: Array.from({ length: 40 }, (_, index) => ({ text: `Message ${index}` })),
    });
    expect(botDreamingAction(huge, activeBot, idle)).toBeNull();
  });

  it.each([
    { driver: "claudeAgent", compacts: true },
    { driver: "codex", compacts: true },
    { driver: "antigravity", compacts: false },
  ])(
    "after a dream near the compaction point on $driver, compacts natively: $compacts",
    ({ driver, compacts }) => {
      const runs = [{ text: "Plan the release" }, serverDreamRun];
      const dreamed = botRecords({ driver, runs });
      expect(botDreamingAction(dreamed, activeBot, idle)).toEqual(
        compacts ? { kind: "compact_after_dream", runId: lastRunId(dreamed) } : null,
      );
      expect(
        botDreamingAction(botRecords({ driver, ...smallContext, runs }), activeBot, idle),
      ).toBeNull();
      const typedPrefix = botRecords({
        driver,
        runs: [{ text: "Plan the release" }, { text: BOT_DREAMING_PROMPT }],
      });
      expect(botDreamingAction(typedPrefix, activeBot, idle)).toEqual(
        compacts
          ? {
              kind: "dream",
              runId: lastRunId(typedPrefix),
              startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
            }
          : null,
      );
    },
  );

  it("skips archived, muted, busy, and compacted Bots", () => {
    const expectSkipped = (
      records: ReturnType<typeof botRecords>,
      bot: Parameters<typeof botDreamingAction>[1] = activeBot,
      options: Parameters<typeof botDreamingAction>[2] = idle,
    ) => expect(botDreamingAction(records, bot, options)).toBeNull();
    expect(botDreamingAction(botRecords(), activeBot, idle)).not.toBeNull();

    expectSkipped(botRecords(), { archivedAt: DateTime.formatIso(at()), muted: false });
    expectSkipped(botRecords(), { archivedAt: null, muted: true });
    expectSkipped(botRecords(), activeBot, { ...idle, hasUnreadBotNews: true });
    const archivedThread = botRecords();
    archivedThread.thread = { ...archivedThread.thread, archivedAt: at() };
    expectSkipped(archivedThread);
    const pendingRequest = botRecords();
    pendingRequest.runtimeRequests = [
      {
        id: RuntimeRequestId.make("request"),
        nodeId: NodeId.make("bot-root-node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at(),
        resolvedAt: null,
      },
    ];
    expectSkipped(pendingRequest);
    const compacted = botRecords({ runs: [{ text: "Plan the release" }, serverCompactRun] });
    expectSkipped(compacted, activeBot, compactedIn(lastRunId(compacted)));
    expectSkipped(
      botRecords({ runs: [{ text: "Hi" }, { text: "Still going", status: "running" }] }),
    );
    const steered = botRecords();
    steered.runs = [
      ...steered.runs,
      {
        ...steered.runs[0]!,
        id: RunId.make("queued"),
        ordinal: 2,
        status: "cancelled",
        startedAt: null,
      },
    ];
    expect(botDreamingAction(steered, activeBot, idle)?.runId).toBe(lastRunId(botRecords()));
  });
});
