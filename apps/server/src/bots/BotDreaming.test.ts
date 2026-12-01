import { describe, expect, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2ThreadProjection,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { BOT_DREAMING_PROMPT } from "@t3tools/shared/botDreaming";
import * as DateTime from "effect/DateTime";

import {
  BOT_DREAMING_COOLDOWN_TURNS,
  BOT_DREAMING_FALLBACK_TURNS,
  BOT_DREAMING_IDLE_DELAY_MS,
  BOT_DREAMING_MIN_TOKENS,
  botDreamingAction,
} from "./BotDreaming.ts";
import {
  at,
  botRecords,
  NOW_MS,
  serverDreamRun,
  serverHandoffRun,
} from "./BotDreaming.testFixtures.ts";
import {
  BOT_SESSION_HANDOFF_DELAY_MS,
  BOT_SESSION_HANDOFF_THRESHOLD_TOKENS,
} from "./BotSessionHandoff.ts";

const activeBot = { archivedAt: null, muted: false };
const idle = { hasPendingBotExchanges: false };
const lastRunId = (records: ReturnType<typeof botRecords>) => records.runs.at(-1)!.id;
const action = (
  records: ReturnType<typeof botRecords>,
  options: Parameters<typeof botDreamingAction>[2] = idle,
) => botDreamingAction(records, activeBot, options);
const turns = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ text: `Message ${index}` }));
const DRIVERS = ["claudeAgent", "codex", "antigravity"];
// Between the idle-dream floor and the handoff threshold.
const BAND_TOKENS = 120_000;

describe("botDreamingAction", () => {
  it.each(DRIVERS)(
    "on %s, crossing the threshold consolidates at once, hands off once, then stops",
    (driver) => {
      const large = { driver, usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS };
      const crossed = botRecords({ ...large, runs: [{ text: "Plan the release" }] });
      expect(action(crossed)).toEqual({
        kind: "dream",
        runId: lastRunId(crossed),
        startMs: NOW_MS + BOT_SESSION_HANDOFF_DELAY_MS,
      });
      const dreamed = botRecords({
        ...large,
        runs: [{ text: "Plan the release" }, serverDreamRun],
      });
      expect(action(dreamed)).toEqual({ kind: "handoff_after_dream", runId: lastRunId(dreamed) });
      const handedOff = botRecords({
        ...large,
        runs: [{ text: "Plan the release" }, serverDreamRun, serverHandoffRun],
      });
      expect(action(handedOff)).toBeNull();
    },
  );

  it("hands off after a Claude consolidation whether the prompt cache is warm or cold", () => {
    const runs = [{ text: "Plan the release" }, serverDreamRun];
    const usedTokens = BOT_SESSION_HANDOFF_THRESHOLD_TOKENS + 10_000;
    for (const cacheExpiresInMs of [undefined, -60_000, 60 * 60_000]) {
      expect(
        action(
          botRecords({
            usedTokens,
            runs,
            ...(cacheExpiresInMs === undefined ? {} : { cacheExpiresInMs }),
          }),
        ),
      ).toMatchObject({ kind: "handoff_after_dream" });
    }
  });

  it.each(DRIVERS)(
    "on %s, never compacts or hands off after a dream below the threshold",
    (driver) => {
      expect(
        action(
          botRecords({
            driver,
            usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS - 1,
            cacheExpiresInMs: 60 * 60_000,
            runs: [{ text: "Plan the release" }, serverDreamRun],
          }),
        ),
      ).toBeNull();
    },
  );

  it("dreams on Claude between the floor and the threshold only after the idle delay", () => {
    const band = botRecords({ usedTokens: BAND_TOKENS });
    expect(action(band)).toEqual({
      kind: "dream",
      runId: lastRunId(band),
      startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
    });
    expect(action(botRecords({ usedTokens: BOT_DREAMING_MIN_TOKENS }))).toMatchObject({
      kind: "dream",
      startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
    });
    expect(action(botRecords({ usedTokens: BOT_DREAMING_MIN_TOKENS - 1 }))).toBeNull();
  });

  it.each(["codex", "antigravity"])(
    "dreams on %s after the idle delay by context size or turn count",
    (driver) => {
      const expected = { kind: "dream", startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS };
      expect(action(botRecords({ driver, usedTokens: BAND_TOKENS }))).toMatchObject(expected);
      const smallContext = { driver, usedTokens: 10_000 };
      expect(action(botRecords(smallContext))).toBeNull();
      const manyTurns = botRecords({
        ...smallContext,
        runs: [serverDreamRun, ...turns(BOT_DREAMING_FALLBACK_TURNS)],
      });
      expect(action(manyTurns)).toMatchObject(expected);
      const sinceDream = botRecords({
        ...smallContext,
        runs: [
          ...turns(BOT_DREAMING_FALLBACK_TURNS),
          serverDreamRun,
          ...turns(BOT_DREAMING_FALLBACK_TURNS - 1),
        ],
      });
      expect(action(sinceDream)).toBeNull();
    },
  );

  it.each(DRIVERS)(
    "on %s, waits out a turn cooldown before dreaming again between the floor and the threshold",
    (driver) => {
      const afterMaintenance = (maintenance: typeof serverDreamRun, turnCount: number) =>
        botRecords({
          driver,
          usedTokens: BAND_TOKENS,
          runs: [{ text: "Plan the release" }, maintenance, ...turns(turnCount)],
        });
      for (const maintenance of [serverDreamRun, serverHandoffRun]) {
        for (let turnCount = 1; turnCount < BOT_DREAMING_COOLDOWN_TURNS; turnCount++) {
          expect(action(afterMaintenance(maintenance, turnCount))).toBeNull();
        }
        expect(action(afterMaintenance(maintenance, BOT_DREAMING_COOLDOWN_TURNS))).toMatchObject({
          kind: "dream",
          startMs: NOW_MS + BOT_DREAMING_IDLE_DELAY_MS,
        });
      }
    },
  );

  it("skips the cooldown once the context reaches the handoff threshold", () => {
    const records = botRecords({
      usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS,
      runs: [{ text: "Plan the release" }, serverDreamRun, ...turns(1)],
    });
    expect(action(records)).toMatchObject({
      kind: "dream",
      startMs: NOW_MS + BOT_SESSION_HANDOFF_DELAY_MS,
    });
  });

  it("treats a typed prefix as conversation, not a consolidation or handoff", () => {
    const typed = (text: string) =>
      botRecords({
        usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS,
        runs: [{ text: "Plan the release" }, { text }],
      });
    expect(action(typed(BOT_DREAMING_PROMPT))).toMatchObject({ kind: "dream" });
    expect(action(typed(serverHandoffRun.text))).toMatchObject({ kind: "dream" });
  });

  describe("waits for the Bot to finish before a handoff", () => {
    const disqualifiers: ReadonlyArray<
      readonly [
        string,
        (records: ReturnType<typeof botRecords>) => Parameters<typeof botDreamingAction>[2] | void,
      ]
    > = [
      [
        "an active run",
        (records) => {
          records.runs = [...records.runs, nextRun(records, { status: "running" })];
        },
      ],
      [
        "a queued run",
        (records) => {
          records.runs = [
            ...records.runs,
            nextRun(records, { status: "queued", startedAt: null, completedAt: null }),
          ];
        },
      ],
      [
        "a pending runtime request",
        (records) => {
          records.runtimeRequests = [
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
        },
      ],
      [
        "background work",
        (records) => {
          records.providerThreads = records.providerThreads.map((providerThread) => ({
            ...providerThread,
            pendingBackgroundTasks: [{ taskId: "task-review", kind: "subagent" }],
          }));
        },
      ],
      ["a pending Bot exchange", () => ({ hasPendingBotExchanges: true })],
      [
        "a pending context transfer",
        (records) => {
          records.contextTransfers = [
            {
              targetThreadId: records.thread.id,
              status: "pending",
            } as unknown as OrchestrationV2ThreadProjection["contextTransfers"][number],
          ];
        },
      ],
    ];

    it.each(disqualifiers)("during %s", (_, disqualify) => {
      for (const runs of [
        [{ text: "Plan the release" }],
        [{ text: "Plan the release" }, serverDreamRun],
      ]) {
        const records = botRecords({ usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS, runs });
        expect(action(records)).not.toBeNull();
        const options = disqualify(records) ?? idle;
        expect(action(records, options)).toBeNull();
      }
    });
  });

  it("skips archived, muted, and compacted Bots", () => {
    const large = { usedTokens: BOT_SESSION_HANDOFF_THRESHOLD_TOKENS };
    expect(action(botRecords(large))).not.toBeNull();
    expect(
      botDreamingAction(
        botRecords(large),
        { archivedAt: DateTime.formatIso(at()), muted: false },
        idle,
      ),
    ).toBeNull();
    expect(
      botDreamingAction(botRecords(large), { archivedAt: null, muted: true }, idle),
    ).toBeNull();
    const archivedThread = botRecords(large);
    archivedThread.thread = { ...archivedThread.thread, archivedAt: at() };
    expect(action(archivedThread)).toBeNull();
    expect(action(botRecords({ ...large, runs: [{ text: "/compact" }] }))).toBeNull();
    expect(
      action(
        botRecords({ ...large, runs: [{ text: "Hi" }, { text: "Still going", status: "failed" }] }),
      ),
    ).toBeNull();
    const steered = botRecords(large);
    steered.runs = [
      ...steered.runs,
      nextRun(steered, { id: RunId.make("queued"), status: "cancelled", startedAt: null }),
    ];
    expect(action(steered)?.runId).toBe(lastRunId(botRecords()));
  });
});

function nextRun(
  records: ReturnType<typeof botRecords>,
  overrides: Partial<ReturnType<typeof botRecords>["runs"][number]>,
): ReturnType<typeof botRecords>["runs"][number] {
  const last = records.runs.at(-1)!;
  return {
    ...last,
    id: RunId.make(`run-${last.ordinal + 1}`),
    ordinal: last.ordinal + 1,
    ...overrides,
  };
}
