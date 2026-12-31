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
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import {
  type BotAttention,
  botAttention,
  botAttentionByKey,
  botKey,
  botWorkToday,
  createBotsEnvironmentAtoms,
  groupBotsForSidebar,
  indexBotsAcrossEnvironments,
  mentionableBotItems,
  projectKey,
  type ScopedBotEntry,
  withoutBotsModeThreads,
} from "./bots.ts";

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

const listResult = (overrides: Partial<BotListResult>): BotListResult => ({
  bots: [],
  backingProjectId: null,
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

  it("indexes nothing for environments without bots", () => {
    const index = indexBotsAcrossEnvironments([[local, listResult({})]]);
    expect(index.bots).toEqual([]);
    expect(index.backingProjectKeys.size).toBe(0);
  });
});

describe("botWorkToday", () => {
  it("groups each other Bot's threads at work and the peer tasks it was given, with what finished today", () => {
    const jasnah = bot("jasnah", { isPrimary: true });
    const navani = bot("navani");
    const sigzil = bot("sigzil");
    const rushu = bot("rushu");
    const index = indexBotsAcrossEnvironments([
      [
        local,
        listResult({
          bots: [jasnah, navani, sigzil, rushu].map((record) => ({
            bot: record,
            status: "idle",
            since: 0,
          })),
        }),
      ],
    ]);
    const worker = (threadId: string, minute: number) => ({
      environmentId: local,
      threadId: ThreadId.make(threadId),
      since: `2026-11-26T00:${String(minute).padStart(2, "0")}:00.000Z`,
    });
    const task = (
      id: string,
      target: BotRecord,
      status: "open" | "done",
      closedAt: string | null,
    ) => ({
      id: BotTaskId.make(id),
      requesterBotId: navani.id,
      targetBotId: target.id,
      parentTaskId: null,
      targetThreadId: target.threadId,
      brief: id,
      status,
      result: null,
      createdAt: "2026-11-26T00:05:00.000Z",
      closedAt,
    });
    const today = botWorkToday(
      index,
      local,
      [
        task("task", sigzil, "open", null),
        task("old", rushu, "done", "2026-11-20T01:00:00.000Z"),
        task("ship", rushu, "done", "2026-11-26T01:10:00.000Z"),
      ],
      {
        [botKey(local, jasnah.id)]: [worker("own", 12)],
        [botKey(local, navani.id)]: [worker("sync", 10)],
      },
      Date.parse("2026-11-26T01:30:00.000Z"),
    );

    expect(
      today.busy.map(({ entry, active }) => [entry.bot.slug, active.map((item) => item.key)]),
    ).toEqual([
      ["navani", ["thread:sync"]],
      ["sigzil", ["peer:task"]],
    ]);
    expect(today.finishedToday.map((item) => [item.owner.bot.slug, item.key])).toEqual([
      ["rushu", "peer:ship"],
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
      [local, listResult({ bots: [{ bot: scout, status: "idle", since: 0 }], backingProjectId })],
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
    const requests = [record("card"), record("secret"), record("command", live)];
    const answered = requests.map((request) => ({
      ...request,
      status: request.kind === "card" ? ("dismissed" as const) : ("resolved" as const),
    }));

    expect(botAttention({}, shell({ pendingRequests: requests }))).toEqual({
      kind: "waiting",
      count: 3,
      waitingFor: "approval",
    });
    expect(botAttention({}, shell({ pendingRequests: answered }))).toEqual({ kind: "none" });
  });

  it("counts a thread it runs that asks once, after its own requests", () => {
    expect(
      botAttention(
        {},
        { ...shell({ pendingRequests: [offer] }), pendingSubagentRequest: "approval" },
      ),
    ).toEqual({ kind: "waiting", count: 2, waitingFor: "card" });
    expect(botAttention({}, { ...shell(), pendingSubagentRequest: "approval" })).toEqual({
      kind: "waiting",
      count: 1,
      waitingFor: "approval",
    });
  });

  it("waits on the user for a card the Bot asked without stopping, as a thread row does", () => {
    expect(botAttention({}, shell({ pendingRequests: [offer] }))).toEqual({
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
      [quiet.threadId]: shell({ latestRunCompletedAt: at(30) }),
      [flagged.threadId]: shell(),
    };
    const attention = botAttentionByKey(
      indexBotsAcrossEnvironments([[local, listResult({ bots: roster })]]),
      ({ threadId }) => shells[threadId] ?? null,
    );
    expect(roster.map(({ bot: record }) => attention[botKey(local, record.id)])).toEqual([
      { kind: "none" },
      { kind: "none" },
      { kind: "unread" },
    ]);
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
