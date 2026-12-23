import {
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  type BotCodingThreadLink,
  type BotListResult,
  type BotRecord,
  BotSlug,
  BotTaskId,
} from "@t3tools/contracts/bot";
import {
  type OrchestrationV2RuntimeRequest,
  pendingRequestSummaries,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import type * as RpcSession from "../rpc/session.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import {
  type BotAttention,
  botAttention,
  botAttentionByKey,
  botKey,
  botsShelfThreads,
  botWorkToday,
  createBotsEnvironmentAtoms,
  groupBotsForSidebar,
  indexBotsAcrossEnvironments,
  mentionableBotItems,
  projectKey,
  type ScopedBotEntry,
  withoutBotsModeThreads,
} from "./bots.ts";
import { threadDragAction } from "./threadOrder.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const noEnvironments = Atom.make({ isReady: false, entries: new Map() });

const bot = (
  slug: string,
  overrides: Partial<Pick<BotRecord, "groupName" | "isPrimary" | "archivedAt">> = {},
): BotRecord => ({
  id: BotId.make(`bot-${slug}`),
  slug: BotSlug.make(slug),
  name: slug,
  role: "",
  groupName: null,
  icon: "bot",
  color: "#6366f1",
  isPrimary: false,
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-haiku" },
  runtimeMode: "full-access",
  systemPromptMode: "custom",
  muted: false,
  threadId: ThreadId.make(`thread-${slug}`),
  folderPath: `/bots/${slug}`,
  archivedAt: null,
  createdAt: "2026-11-26T00:00:00.000Z",
  updatedAt: "2026-11-26T00:00:00.000Z",
  ...overrides,
});

const link = (
  owner: BotRecord,
  threadId: string,
  status: BotCodingThreadLink["status"],
  minute: number,
): BotCodingThreadLink => ({
  botId: owner.id,
  threadId: ThreadId.make(threadId),
  status,
  createdAt: `2026-11-26T00:${String(minute).padStart(2, "0")}:00.000Z`,
  closedAt: status === "open" ? null : "2026-11-26T01:00:00.000Z",
  environmentId: null,
});

const listResult = (overrides: Partial<BotListResult>): BotListResult => ({
  bots: [],
  backingProjectId: null,
  codingThreads: [],
  groups: [],
  ...overrides,
});

const entry = (environmentId: EnvironmentId, record: BotRecord): ScopedBotEntry => ({
  environmentId,
  bot: record,
  status: "idle",
});

describe("indexBotsAcrossEnvironments", () => {
  const scout = bot("scout");
  const planner = bot("planner");

  it("scopes bots and backing projects to their environment", () => {
    const sameThreadElsewhere = { ...scout, id: BotId.make("bot-remote-scout") };
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [{ bot: scout, status: "working", since: 0 }],
          backingProjectId: ProjectId.make("bots-project"),
        }),
      ],
      [remote, listResult({ bots: [{ bot: sameThreadElsewhere, status: "idle", since: 0 }] })],
    ]);

    expect(index.bots.map(({ environmentId, bot }) => [environmentId, bot.id])).toEqual([
      [local, scout.id],
      [remote, sameThreadElsewhere.id],
    ]);
    expect(
      index.botByThreadKey.get(scopedThreadKey({ environmentId: local, threadId: scout.threadId })),
    ).toEqual({ environmentId: local, bot: scout, status: "working" });
    expect(
      index.botByThreadKey.get(scopedThreadKey({ environmentId: remote, threadId: scout.threadId }))
        ?.bot.id,
    ).toBe(sameThreadElsewhere.id);
    expect([...index.backingProjectKeys]).toEqual([
      projectKey(local, ProjectId.make("bots-project")),
    ]);
  });

  it("resolves each coding thread to its newest supervising active bot and counts open links", () => {
    const retired = bot("retired", { archivedAt: "2026-11-25T00:00:00.000Z" });
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [
            { bot: scout, status: "idle", since: 0 },
            { bot: planner, status: "idle", since: 0 },
            { bot: retired, status: "idle", since: 0 },
          ],
          codingThreads: [
            link(planner, "thread-shared", "open", 30),
            link(scout, "thread-fix", "done", 10),
            link(scout, "thread-shared", "done", 5),
            link(scout, "thread-docs", "open", 20),
            link(bot("deleted"), "thread-orphan", "open", 40),
            link(retired, "thread-shared", "open", 50),
            link(retired, "thread-retired", "open", 45),
          ],
        }),
      ],
      [remote, listResult({ bots: [{ bot: scout, status: "idle", since: 0 }] })],
    ]);

    const supervisor = (environmentId: EnvironmentId, threadId: string) =>
      index.supervisorByCodingThreadKey.get(
        scopedThreadKey({ environmentId, threadId: ThreadId.make(threadId) }),
      );
    expect(supervisor(local, "thread-shared")?.botEntry.bot.id).toBe(planner.id);
    expect(supervisor(local, "thread-shared")?.link.status).toBe("open");
    expect(supervisor(local, "thread-fix")?.botEntry).toEqual(entry(local, scout));
    expect(supervisor(local, "thread-orphan")).toBeUndefined();
    expect(supervisor(local, "thread-retired")).toBeUndefined();
    expect(supervisor(remote, "thread-fix")).toBeUndefined();
    expect(index.codingThreadsByBotKey.get(botKey(local, retired.id))).toBeUndefined();
    expect(
      index.botByThreadKey.get(
        scopedThreadKey({ environmentId: local, threadId: retired.threadId }),
      )?.bot.id,
    ).toBe(retired.id);

    expect(
      index.codingThreadsByBotKey
        .get(botKey(local, scout.id))
        ?.map(({ environmentId, link }) => [environmentId, link.threadId]),
    ).toEqual([
      [local, "thread-docs"],
      [local, "thread-fix"],
      [local, "thread-shared"],
    ]);
    expect(index.codingThreadsByBotKey.get(botKey(remote, scout.id))).toBeUndefined();
  });

  it("files a link to a thread in another environment under that environment", () => {
    const onRemote = { ...link(scout, "thread-on-remote", "open", 10), environmentId: remote };
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({ bots: [{ bot: scout, status: "idle", since: 0 }], codingThreads: [onRemote] }),
      ],
    ]);

    expect(
      index.supervisorByCodingThreadKey.get(
        scopedThreadKey({ environmentId: remote, threadId: onRemote.threadId }),
      )?.botEntry,
    ).toEqual(entry(local, scout));
    expect(
      index.supervisorByCodingThreadKey.has(
        scopedThreadKey({ environmentId: local, threadId: onRemote.threadId }),
      ),
    ).toBe(false);
    expect(
      index.codingThreadsByBotKey
        .get(botKey(local, scout.id))
        ?.map(({ environmentId, link }) => [environmentId, link.threadId]),
    ).toEqual([[remote, "thread-on-remote"]]);
  });

  it("indexes nothing for environments without bots", () => {
    const index = indexBotsAcrossEnvironments([[local, listResult({})]]);
    expect(index.bots).toEqual([]);
    expect(index.supervisorByCodingThreadKey.size).toBe(0);
    expect(index.backingProjectKeys.size).toBe(0);
  });
});

describe("botWorkToday", () => {
  it("groups each Bot's open work, peer tasks it was given included, with what it finished today", () => {
    const navani = bot("navani");
    const sigzil = bot("sigzil");
    const rushu = bot("rushu");
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [navani, sigzil, rushu].map((record) => ({
            bot: record,
            status: "idle",
            since: 0,
          })),
          codingThreads: [
            link(navani, "sync", "open", 10),
            link(navani, "dock", "done", 5),
            { ...link(rushu, "old", "done", 1), closedAt: "2026-11-20T01:00:00.000Z" },
            { ...link(rushu, "ship", "done", 7), closedAt: "2026-11-26T01:10:00.000Z" },
          ],
        }),
      ],
    ]);
    const navaniAsksSigzil = {
      kind: "bot" as const,
      id: BotTaskId.make("task"),
      requesterBotId: navani.id,
      targetBotId: sigzil.id,
      mode: "help" as const,
      parentTaskId: null,
      targetThreadId: sigzil.threadId,
      brief: "Review the webhook retries",
      status: "open" as const,
      result: null,
      createdAt: "2026-11-26T00:20:00.000Z",
      closedAt: null,
    };

    const today = botWorkToday(
      index,
      local,
      [navaniAsksSigzil],
      new Set(),
      Date.parse("2026-11-26T01:30:00.000Z"),
    );

    expect(
      today.busy.map(({ entry, active }) => [entry.bot.slug, active.map((item) => item.key)]),
    ).toEqual([
      ["navani", ["thread:sync"]],
      ["sigzil", ["peer:task"]],
    ]);
    expect(today.finishedToday.map((item) => [item.owner.bot.slug, item.key])).toEqual([
      ["rushu", "thread:ship"],
      ["navani", "thread:dock"],
    ]);
  });
});

describe("botsLive", () => {
  // One app launch against an environment that stays unreachable until `connect`, sharing the
  // device's query store with every other launch.
  const launch = Effect.fn("TestBots.launch")(function* (
    deviceStore: Map<string, string>,
    serverRoster: BotListResult,
  ) {
    const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
    const supervisor = {
      target: { environmentId: local },
      session,
    } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    const registry = {
      followStream: (_environmentId: EnvironmentId, stream: Stream.Stream<unknown>) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry),
        Layer.succeed(EnvironmentQueryStore, {
          load: (environmentId, key) =>
            Effect.sync(() => Option.fromUndefinedOr(deviceStore.get(`${environmentId}:${key}`))),
          save: (environmentId, key, payload) =>
            Effect.sync(() => {
              deviceStore.set(`${environmentId}:${key}`, payload);
            }),
        }),
      ),
    );
    const roster = createBotsEnvironmentAtoms(runtime, noEnvironments).botsLive({
      environmentId: local,
      input: { includeArchived: true },
    });
    const atomRegistry = AtomRegistry.make();
    const shown: Array<BotListResult> = [];
    const serverAnswered = yield* Deferred.make<void>();
    const unsubscribe = atomRegistry.subscribe(
      roster,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        shown.push(result.value);
        if (result.value.bots[0]?.status === serverRoster.bots[0]?.status) {
          Deferred.doneUnsafe(serverAnswered, Exit.void);
        }
      },
      { immediate: true },
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribe();
        atomRegistry.dispose();
      }),
    );
    const client = {
      [WS_METHODS.botsSubscribe]: () => Stream.concat(Stream.succeed(serverRoster), Stream.never),
    };
    return {
      shown,
      connect: SubscriptionRef.set(
        session,
        Option.some({ client } as unknown as RpcSession.RpcSession),
      ).pipe(Effect.andThen(Deferred.await(serverAnswered))),
    };
  });

  it.effect("shows the roster an environment last reported before it reconnects", () =>
    Effect.gen(function* () {
      const deviceStore = new Map<string, string>();
      const lastSeen = listResult({ bots: [{ bot: bot("scout"), status: "idle", since: 0 }] });
      const reconnected = listResult({
        bots: [{ bot: bot("scout"), status: "working", since: 0 }],
      });

      const first = yield* launch(deviceStore, lastSeen);
      yield* first.connect;

      const relaunch = yield* launch(deviceStore, reconnected);
      yield* relaunch.connect;
      expect(relaunch.shown).toEqual([lastSeen, reconnected]);
    }),
  );
});

describe("mentionableBotItems", () => {
  it("offers the environment's live Bots whose slug or name matches, except the composer's own", () => {
    const entry = (environmentId: EnvironmentId, record: BotRecord): ScopedBotEntry => ({
      environmentId,
      bot: record,
      status: "idle",
    });
    const designer = { ...bot("design"), name: "Review Designer" };
    const reviewer = { ...bot("reviewer"), name: "Reviewer", role: " Reviews PRs " };
    const roster = [
      entry(local, designer),
      entry(local, reviewer),
      entry(local, bot("reviewer-old", { archivedAt: "2026-11-01T00:00:00.000Z" })),
      entry(remote, bot("reviewer-remote")),
      entry(local, bot("writer")),
    ];

    expect(mentionableBotItems(roster, local, "@Review", null)).toEqual([
      { id: "bot:bot-design", bot: designer, label: "Review Designer", description: "@design" },
      {
        id: "bot:bot-reviewer",
        bot: reviewer,
        label: "Reviewer",
        description: "@reviewer · Reviews PRs",
      },
    ]);
    expect(
      mentionableBotItems(roster, local, "", reviewer.threadId).map(({ bot }) => bot.slug),
    ).toEqual(["design", "writer"]);
  });
});

describe("withoutBotsModeThreads", () => {
  const scout = bot("scout");
  const backingProjectId = ProjectId.make("bots-project");
  const repoProjectId = ProjectId.make("repo");
  const shell = (environmentId: EnvironmentId, projectId: ProjectId, threadId: string) => ({
    environmentId,
    projectId,
    id: ThreadId.make(threadId),
  });

  it("drops Bot threads and backing-project threads but keeps Bot-started coding threads", () => {
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [{ bot: scout, status: "idle", since: 0 }],
          backingProjectId,
          codingThreads: [link(scout, "thread-fix", "open", 10)],
        }),
      ],
    ]);
    const botThread = shell(local, repoProjectId, scout.threadId);
    const backingThread = shell(local, backingProjectId, "thread-scratch");
    const codingThread = shell(local, repoProjectId, "thread-fix");
    const sameIdsElsewhere = shell(remote, backingProjectId, scout.threadId);

    expect(
      withoutBotsModeThreads([botThread, backingThread, codingThread, sameIdsElsewhere], index),
    ).toEqual([codingThread, sameIdsElsewhere]);
  });
});

describe("Bots shelf", () => {
  const now = "2026-11-26T12:00:00.000Z";

  it("holds a Bot's open threads until they are pinned, snoozed, settled or archived", () => {
    const scout = bot("scout");
    const [sample] = previewThreads({
      environmentId: local,
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse(now),
      random: null,
    });
    const thread = (id: string, state: Partial<(typeof sample & {})["thread"]> = {}) => ({
      ...sample!.thread,
      id: ThreadId.make(id),
      pinnedAt: null,
      settledOverride: null,
      archivedAt: null,
      ...state,
    });
    const threads = [
      thread("mine"),
      thread("open"),
      thread("pinned", { pinnedAt: now }),
      thread("snoozed", { snoozedUntil: "2026-11-27T12:00:00.000Z", snoozedAt: now }),
      thread("settled", { settledOverride: "settled" }),
      thread("archived", { archivedAt: now }),
    ];
    const { supervisorByCodingThreadKey } = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [{ bot: scout, status: "idle", since: 0 }],
          codingThreads: threads.slice(1).map(({ id }) => link(scout, id, "open", 10)),
        }),
      ],
    ]);

    expect(botsShelfThreads(threads, supervisorByCodingThreadKey, now).map(({ id }) => id)).toEqual(
      ["open"],
    );
  });

  it("lets its threads be dragged to Pinned or Settled, and nothing be dragged in", () => {
    const from = (source: "pinned" | "active" | "bots" | "snoozed" | "settled") =>
      (["pinned", "active", "bots", "settled"] as const).filter(
        (destination) => threadDragAction(source, destination) !== null,
      );

    expect(from("bots")).toEqual(["pinned", "settled"]);
    for (const source of ["pinned", "active", "snoozed", "settled"] as const) {
      expect(from(source)).not.toContain("bots");
    }
  });
});

describe("groupBotsForSidebar", () => {
  it("pins the first active primary bot and lists groups in the listed order, empty ones too, before ungrouped bots", () => {
    const archivedPrimary = entry(
      local,
      bot("old-chief", { isPrimary: true, archivedAt: "2026-11-25T00:00:00.000Z" }),
    );
    const chief = entry(local, bot("chief", { isPrimary: true }));
    const remoteChief = entry(remote, bot("remote-chief", { isPrimary: true }));
    const loose = entry(local, bot("loose"));
    const writer = entry(local, bot("writer", { groupName: "writing" }));
    const builder = entry(remote, bot("builder", { groupName: "Engineering" }));
    const reviewer = entry(local, bot("reviewer", { groupName: "Engineering" }));
    const editor = entry(local, bot("editor", { groupName: "writing" }));
    const archived = entry(
      local,
      bot("retired", { groupName: "Engineering", archivedAt: "2026-11-25T00:00:00.000Z" }),
    );

    expect(
      groupBotsForSidebar(
        [archivedPrimary, loose, chief, writer, builder, remoteChief, reviewer, editor, archived],
        {},
        [
          { environmentId: remote, name: "Later" },
          { environmentId: local, name: "writing" },
        ],
      ),
    ).toEqual({
      waiting: [],
      primary: chief,
      groups: [
        { name: "Later", bots: [] },
        { name: "writing", bots: [writer, editor] },
        { name: "Engineering", bots: [builder, reviewer] },
        { name: null, bots: [loose, remoteChief] },
      ],
    });
  });

  it("returns no primary and no groups for an empty roster", () => {
    expect(groupBotsForSidebar([], {})).toEqual({ waiting: [], primary: null, groups: [] });
  });

  it("leads with Bots waiting on the user, most open cards first, ahead of the primary", () => {
    const chief = entry(local, bot("chief", { isPrimary: true }));
    const writer = entry(local, bot("writer"));
    const reviewer = entry(local, bot("reviewer"));
    const reader = entry(local, bot("reader"));
    const waiting = { kind: "waiting", waitingFor: "approval" } as const;
    const attention: Record<string, BotAttention> = {
      [botKey(local, chief.bot.id)]: { ...waiting, count: 1 },
      [botKey(local, reviewer.bot.id)]: { ...waiting, count: 3 },
      [botKey(local, reader.bot.id)]: { kind: "unread" },
    };

    expect(groupBotsForSidebar([chief, writer, reviewer, reader], attention)).toEqual({
      waiting: [reviewer, chief],
      primary: null,
      groups: [{ name: null, bots: [writer, reader] }],
    });
  });
});

describe("botAttention", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-11-26T00:${minute}:00.000Z`);
  const record = (
    kind: OrchestrationV2RuntimeRequest["kind"],
    responseCapability: OrchestrationV2RuntimeRequest["responseCapability"] = { type: "held" },
  ): OrchestrationV2RuntimeRequest => ({
    id: RuntimeRequestId.make(kind),
    nodeId: NodeId.make(kind),
    providerTurnId: null,
    nativeRequestRef: null,
    kind,
    status: "pending",
    responseCapability,
    createdAt: at(10),
    resolvedAt: null,
  });
  const offer = record("card", { type: "message" });
  const shell = (
    overrides: Partial<{
      readonly pendingRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
      readonly status: "idle" | "running";
      readonly latestRunCompletedAt: DateTime.Utc;
      readonly delegatedFrom: { environmentId: EnvironmentId; threadId: ThreadId; title: string };
    }> = {},
    id = ThreadId.make("thread"),
  ) => ({
    source: {
      id,
      status: "idle" as const,
      latestRunCompletedAt: at(15),
      lastVisitedAt: at(20),
      ...overrides,
      pendingRequests: pendingRequestSummaries(overrides.pendingRequests ?? []),
    },
  });
  it("counts a pending card, approval and secret, and drops them once answered or hidden", () => {
    const live = { type: "live", providerSessionId: ProviderSessionId.make("session") } as const;
    const own = [record("card"), record("secret")];
    const coding = [record("command", live)];
    const attentionFor = (
      ownRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
      codingRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
    ) =>
      botAttention({}, shell({ pendingRequests: ownRequests }), [
        shell({ pendingRequests: codingRequests }),
        null,
      ]);
    const answered = (requests: ReadonlyArray<OrchestrationV2RuntimeRequest>) =>
      requests.map((request) => ({
        ...request,
        status: request.kind === "card" ? ("dismissed" as const) : ("resolved" as const),
      }));

    expect(attentionFor(own, coding)).toEqual({ kind: "waiting", count: 3, waitingFor: "secret" });
    expect(attentionFor(answered(own), answered(coding))).toEqual({ kind: "none" });
  });

  it("waits on the user for a card the Bot asked without stopping, as a thread row does", () => {
    expect(botAttention({}, shell({ pendingRequests: [offer] }), [])).toEqual({
      kind: "waiting",
      count: 1,
      waitingFor: "card",
    });
  });

  it("shows the dot only when the roster says the Bot's chat has something new", () => {
    const working = bot("working");
    const quiet = bot("quiet");
    const flagged = bot("flagged");
    const roster: BotListResult["bots"] = [
      { bot: working, status: "working", since: 0 },
      { bot: quiet, status: "idle", since: 0 },
      { bot: flagged, status: "idle", since: 0, unread: true },
    ];
    const shells: Readonly<Record<string, ReturnType<typeof shell>>> = {
      [working.threadId]: shell({ status: "running" }),
      coding: shell(),
      [quiet.threadId]: shell({ latestRunCompletedAt: at(30) }),
      [flagged.threadId]: shell(),
    };
    const attention = botAttentionByKey(
      indexBotsAcrossEnvironments([
        [local, listResult({ bots: roster, codingThreads: [link(working, "coding", "open", 1)] })],
      ]),
      ({ threadId }) => shells[threadId] ?? null,
    );
    expect(roster.map(({ bot: record }) => attention[botKey(local, record.id)])).toEqual([
      { kind: "none" },
      { kind: "none" },
      { kind: "unread" },
    ]);
  });

  it("counts a coding thread it launched once, though the Bot's thread hears it ask too", () => {
    const launcher = bot("launcher");
    const command = record("command", {
      type: "live",
      providerSessionId: ProviderSessionId.make("session"),
    });
    const fromLauncher = { environmentId: local, threadId: launcher.threadId, title: "launcher" };
    const attentionWith = (codingThread: ReturnType<typeof shell>) =>
      botAttentionByKey(
        indexBotsAcrossEnvironments([
          [
            local,
            listResult({
              bots: [{ bot: launcher, status: "idle", since: 0 }],
              codingThreads: [link(launcher, "coding", "open", 1)],
            }),
          ],
        ]),
        ({ threadId }) =>
          threadId === launcher.threadId
            ? { ...shell({}, launcher.threadId), pendingSubagentRequest: "approval" as const }
            : codingThread,
      )[botKey(local, launcher.id)];

    expect(
      attentionWith(
        shell({ pendingRequests: [command], delegatedFrom: fromLauncher }, ThreadId.make("coding")),
      ),
    ).toEqual({ kind: "waiting", count: 1, waitingFor: "approval" });
    // A thread it only watches asks elsewhere, so the Bot's own subagent still counts.
    expect(attentionWith(shell({ pendingRequests: [command] }, ThreadId.make("coding")))).toEqual({
      kind: "waiting",
      count: 2,
      waitingFor: "approval",
    });
  });
});

describe("botTasks", () => {
  it.effect("reads the tasks again when the Bot roster stream emits", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-1");
      const botId = BotId.make("bot-writer");
      let status: "open" | "done" = "open";
      const roster = yield* PubSub.unbounded<BotListResult>();
      const subscribeInputs: unknown[] = [];
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "test" }),
        session: yield* SubscriptionRef.make(
          Option.some({
            client: {
              [WS_METHODS.botsSubscribe]: (input: unknown) => {
                subscribeInputs.push(input);
                return Stream.fromPubSub(roster);
              },
              [WS_METHODS.botsListTasks]: () => Effect.sync(() => ({ tasks: [{ status }] })),
            },
          } as unknown as RpcSession.RpcSession),
        ),
        state: yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        }),
      } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
          run: (_environmentId, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_environmentId, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      );
      const { botsLive, botTasks } = createBotsEnvironmentAtoms(runtime, noEnvironments);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const tasks = botTasks({ environmentId, input: { botId } });
      const readStatus = AtomRegistry.getResult(registry, tasks, {
        suspendOnWaiting: true,
      }).pipe(Effect.map((result) => (result.tasks[0] as { status: string }).status));

      registry.mount(botsLive({ environmentId, input: { includeArchived: true } }));
      registry.mount(tasks);
      expect(yield* readStatus).toBe("open");

      status = "done";
      yield* PubSub.publish(roster, listResult({}));
      yield* Effect.yieldNow;
      expect(yield* readStatus).toBe("done");
      expect(subscribeInputs).toEqual([{ includeArchived: true }]);
    }),
  );
});
