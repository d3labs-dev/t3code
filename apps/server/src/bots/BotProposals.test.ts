import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  type RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type BotCreateInput, BotId, BotSlug } from "@t3tools/contracts/bot";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as BotFolders from "./BotFolders.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const leadThreadId = ThreadId.make("thread:lead");

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];
const database = SqlitePersistence.layerMemory;
const orchestration = Layer.mergeAll(
  database,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  EffectOutbox.layer.pipe(Layer.provide(database)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-proposals" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

/** BotService over the real orchestrator, with a Lead Bot whose thread is mid-turn. */
const withLead = <A, E>(
  body: (input: {
    readonly bots: BotService.BotService["Service"];
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly lead: Effect.Success<ReturnType<BotService.BotService["Service"]["create"]>>["bot"];
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: "t3-bot-proposals-",
    });
    let backingProjectId: ProjectId | null = null;
    const layer = BotService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          BotStore.layerMemory,
          BotFolders.layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, baseDir)),
            Layer.provide(NodeCrypto.layer),
          ),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: (threadId, fields, filter) =>
              orchestrator.getThreadRecords(threadId, fields, filter),
            dispatch: (command) => orchestrator.dispatch(command),
            getThreadShell: (threadId) => orchestrator.getThreadShell(threadId),
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.ServerSettingsService.layerTest(),
          ServerConfig.layerTest(baseDir, baseDir),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) =>
              Effect.gen(function* () {
                if (input.title === "Lead") {
                  return { threadId: leadThreadId, projection: {} as never, resumed: false };
                }
                const threadId = ThreadId.make(`thread:${input.commandId}`);
                yield* orchestrator.dispatch({
                  type: "thread.create",
                  commandId: input.commandId,
                  threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                  branch: null,
                  worktreePath: null,
                  createdBy: input.createdBy,
                  creationSource: input.creationSource,
                });
                return { threadId, projection: {} as never, resumed: false };
              }).pipe(Effect.orDie),
          }),
          Layer.mock(ProjectService.ProjectService)({
            bootstrap: (input) =>
              Effect.sync(() => {
                backingProjectId ??= input.projectId;
                return { project: { id: backingProjectId }, created: true } as never;
              }),
            getByWorkspaceRoot: () =>
              Effect.succeed(
                backingProjectId === null
                  ? Option.none()
                  : Option.some({ id: backingProjectId } as never),
              ),
          }),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-lead"),
        threadId: leadThreadId,
        projectId: ProjectId.make("project:bots"),
        title: "Lead",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "server",
      });
      const lead = (yield* bots.create({ name: "Lead", modelSelection })).bot;
      yield* say("Plan the team.", 0)(orchestrator);
      return yield* body({ bots, orchestrator, lead });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, orchestration)));

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

/** A message in the Lead's thread: typed by the user unless `from` says otherwise. */
const say =
  (
    text: string,
    n: number,
    from: Partial<Pick<MessageDispatch, "createdBy" | "senderThreadId" | "scheduledTaskId">> = {},
  ) =>
  (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`say:${n}`),
      threadId: leadThreadId,
      messageId: MessageId.make(`message:say:${n}`),
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      ...from,
    });

/** Each proposal's card and how it stands, in the order they were posted. */
const proposals = (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  Effect.gen(function* () {
    const { turnItems, runtimeRequests } = yield* orchestrator.getThreadRecords(
      leadThreadId,
      ["turnItems", "runtimeRequests"],
      { turnItemTypes: ["bot_design_request"] },
    );
    return turnItems.flatMap((item) => {
      if (item.type !== "bot_design_request") return [];
      const request = runtimeRequests.find((candidate) => candidate.id === item.requestId);
      return [
        {
          slug: item.design.slug,
          status: request?.status,
          botDesign: request?.botDesign,
          changedFields: item.changedFields,
        },
      ];
    });
  });

const wakes = (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  orchestrator
    .getThreadRecords(leadThreadId, ["messages"])
    .pipe(
      Effect.map(({ messages }) =>
        messages.filter((message) => message.id.startsWith("bot-created:")).map(({ text }) => text),
      ),
    );

const design = (name: string, extra: Partial<BotCreateInput> = {}): BotCreateInput => ({
  name,
  modelSelection,
  ...extra,
});

const create = (bots: BotService.BotService["Service"], requestId: RuntimeRequestId, n = 1) =>
  bots.createProposed({
    threadId: leadThreadId,
    requestId,
    commandId: CommandId.make(`create:${requestId}:${n}`),
  });

const hide = (orchestrator: Orchestrator.OrchestratorV2["Service"], requestId: RuntimeRequestId) =>
  orchestrator.dispatch({
    type: "runtime-request.dismiss",
    commandId: CommandId.make(`hide:${requestId}`),
    threadId: leadThreadId,
    requestId,
  });

it.effect("posts each proposal as a waiting card, filled in, and makes no Bot", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const scout = yield* bots.propose({ proposer: lead, design: design("Scout") });
      yield* bots.propose({ proposer: lead, design: design("Pilot", { slug: "pilot" as never }) });

      expect(yield* proposals(orchestrator)).toEqual([
        { slug: "scout", status: "pending", botDesign: undefined, changedFields: undefined },
        { slug: "pilot", status: "pending", botDesign: undefined, changedFields: undefined },
      ]);
      expect(scout.design.documents?.soul).toContain("# Scout");
      const { runtimeRequests } = yield* orchestrator.getThreadRecords(leadThreadId, [
        "runtimeRequests",
      ]);
      expect(runtimeRequests.find(({ id }) => id === scout.requestId)).toMatchObject({
        kind: "bot_design",
        responseCapability: { type: "message" },
      });
      expect((yield* bots.list({})).bots.map(({ bot }) => bot.slug)).toEqual(["lead"]);
    }),
  ),
);

it.effect("creates the Bot from the stored design, once, and tells the proposer once", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const { requestId } = yield* bots.propose({
        proposer: lead,
        design: design("Scout", { role: "Checks sources" }),
      });
      yield* create(bots, requestId);

      const scout = Option.getOrThrow(yield* bots.getBySlug("scout" as never));
      expect(scout).toMatchObject({ role: "Checks sources" });
      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "resolved",
          botDesign: { type: "created", botId: scout.id, slug: "scout" },
          changedFields: undefined,
        },
      ]);
      expect(yield* create(bots, requestId, 2).pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* wakes(orchestrator)).toEqual([
        "The user created @scout from your proposal. Brief it with bot_message.",
      ]);
      expect((yield* bots.list({})).bots).toHaveLength(2);
    }),
  ),
);

it.effect(
  "keeps a card waiting with the error when its slug was taken, and a retry creates it",
  () =>
    withLead(({ bots, orchestrator, lead }) =>
      Effect.gen(function* () {
        const { requestId } = yield* bots.propose({ proposer: lead, design: design("Scout") });
        const squatter = (yield* bots.create(design("Scout"))).bot;

        yield* create(bots, requestId);
        expect(yield* proposals(orchestrator)).toEqual([
          {
            slug: "scout",
            status: "pending",
            botDesign: { type: "failed", error: 'A Bot with the slug "scout" already exists.' },
            changedFields: undefined,
          },
        ]);
        expect(yield* wakes(orchestrator)).toEqual([]);

        yield* bots.delete({ botId: squatter.id });
        yield* create(bots, requestId, 2);
        expect((yield* proposals(orchestrator))[0]).toMatchObject({
          status: "resolved",
          botDesign: { type: "created", slug: "scout" },
        });
      }),
    ),
);

it.effect("hiding a card dismisses it and wakes nobody", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const { requestId } = yield* bots.propose({ proposer: lead, design: design("Scout") });
      yield* hide(orchestrator, requestId);

      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "dismissed",
          botDesign: undefined,
          changedFields: undefined,
        },
      ]);
      expect(yield* wakes(orchestrator)).toEqual([]);
      expect((yield* bots.list({})).bots).toHaveLength(1);
    }),
  ),
);

it.effect("a person's message withdraws every card still waiting, a failed one too", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const [made, hidden, failing] = yield* Effect.forEach(
        ["Made", "Hidden", "Failing", "Waiting"],
        (name) => bots.propose({ proposer: lead, design: design(name) }),
      );
      yield* create(bots, made!.requestId);
      yield* hide(orchestrator, hidden!.requestId);
      yield* bots.create(design("Failing"));
      yield* create(bots, failing!.requestId);
      const before = yield* proposals(orchestrator);
      expect(before.map(({ status }) => status)).toEqual([
        "resolved",
        "dismissed",
        "pending",
        "pending",
      ]);

      yield* say("Actually, only two of these.", 1)(orchestrator);
      expect(yield* proposals(orchestrator)).toEqual([
        before[0],
        before[1],
        { ...before[2], status: "cancelled", botDesign: { type: "superseded" } },
        { ...before[3], status: "cancelled", botDesign: { type: "superseded" } },
      ]);
    }),
  ),
);

it.effect("a re-proposal names what changed from the one a message withdrew", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const scout = (role: string) =>
        design("Scout", { role, documents: { soul: "# Scout\n\nI cite sources." } });
      yield* bots.propose({ proposer: lead, design: scout("Checks sources") });
      yield* say("Make it a researcher.", 1)(orchestrator);
      yield* bots.propose({ proposer: lead, design: scout("Researches") });
      yield* bots.propose({ proposer: lead, design: design("Pilot") });

      expect((yield* proposals(orchestrator)).map(({ changedFields }) => changedFields)).toEqual([
        undefined,
        ["role"],
        undefined,
      ]);
    }),
  ),
);

it.effect(
  "only a person's message withdraws cards: a peer Bot, the server and a schedule don't",
  () =>
    withLead(({ bots, orchestrator, lead }) =>
      Effect.gen(function* () {
        yield* bots.propose({ proposer: lead, design: design("Scout") });
        yield* say("Reply from a peer.", 1, { senderThreadId: ThreadId.make("thread:peer") })(
          orchestrator,
        );
        yield* say("[Help from Bot: Scout (scout), task 1, done.]", 2, { createdBy: "agent" })(
          orchestrator,
        );
        yield* say("Daily run, 08:00.", 3, { scheduledTaskId: ScheduledTaskId.make("task:daily") })(
          orchestrator,
        );
        expect((yield* proposals(orchestrator)).map(({ status }) => status)).toEqual(["pending"]);

        yield* say("Not this one.", 4)(orchestrator);
        expect((yield* proposals(orchestrator)).map(({ status }) => status)).toEqual(["cancelled"]);
      }),
    ),
);

it.effect("a Create clicked as a message withdrew the card still makes the Bot", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const { requestId } = yield* bots.propose({ proposer: lead, design: design("Scout") });
      yield* say("Hmm, wait.", 1)(orchestrator);
      yield* create(bots, requestId);

      const scout = Option.getOrThrow(yield* bots.getBySlug("scout" as never));
      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "resolved",
          botDesign: { type: "created", botId: scout.id, slug: "scout" },
          changedFields: undefined,
        },
      ]);
    }),
  ),
);

it.effect("a new proposal for a slug replaces its waiting card and names what changed", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const soul = { soul: "# Scout\n\nI cite sources." };
      yield* bots.propose({
        proposer: lead,
        design: design("Scout", { role: "Checks sources", documents: soul }),
      });
      yield* bots.propose({
        proposer: lead,
        design: design("Scout", { role: "Researches", documents: soul }),
      });

      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "cancelled",
          botDesign: { type: "superseded" },
          changedFields: undefined,
        },
        { slug: "scout", status: "pending", botDesign: undefined, changedFields: ["role"] },
      ]);
    }),
  ),
);

it.effect(
  "a failed card a message withdrew is replaced by one re-proposal that names the change",
  () =>
    withLead(({ bots, orchestrator, lead }) =>
      Effect.gen(function* () {
        const soul = { soul: "# Scout\n\nI cite sources." };
        const { requestId } = yield* bots.propose({
          proposer: lead,
          design: design("Scout", { role: "Checks sources", documents: soul }),
        });
        const squatter = (yield* bots.create(design("Scout"))).bot;
        yield* create(bots, requestId);
        yield* say("Make it a researcher.", 1)(orchestrator);
        yield* bots.delete({ botId: squatter.id });
        yield* bots.propose({
          proposer: lead,
          design: design("Scout", { role: "Researches", documents: soul }),
        });

        expect(yield* proposals(orchestrator)).toEqual([
          {
            slug: "scout",
            status: "cancelled",
            botDesign: { type: "superseded" },
            changedFields: undefined,
          },
          { slug: "scout", status: "pending", botDesign: undefined, changedFields: ["role"] },
        ]);
      }),
    ),
);

it.effect("a Create retried after a crash records the Bot the first try made", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const scout = yield* bots.propose({ proposer: lead, design: design("Scout") });
      const made = (yield* bots.create(scout.design, lead.threadId)).bot;
      yield* create(bots, scout.requestId);

      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "resolved",
          botDesign: { type: "created", botId: made.id, slug: "scout" },
          changedFields: undefined,
        },
      ]);
      expect((yield* bots.list({})).bots).toHaveLength(2);
    }),
  ),
);

it.effect("archiving the Bot's thread closes its waiting cards", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      yield* bots.propose({ proposer: lead, design: design("Scout") });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-lead"),
        threadId: leadThreadId,
      });
      expect((yield* proposals(orchestrator)).map(({ status }) => status)).toEqual(["cancelled"]);
    }),
  ),
);

it.effect("a proposal takes the parts of the model it leaves out from its Bot", () =>
  withLead(({ bots, lead }) =>
    Effect.gen(function* () {
      const { modelSelection: _, ...unset } = design("Scout");
      const scout = yield* bots.propose({ proposer: lead, design: unset });
      const pilot = yield* bots.propose({
        proposer: lead,
        design: { ...design("Pilot"), modelSelection: { model: "gpt-5.1-codex-mini" } },
      });

      expect(scout.design.modelSelection).toEqual(lead.modelSelection);
      expect(pilot.design.modelSelection).toEqual({ instanceId, model: "gpt-5.1-codex-mini" });
    }),
  ),
);

it.effect("a late outcome neither rewrites the proposal nor undoes a created Bot", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const { requestId } = yield* bots.propose({ proposer: lead, design: design("Scout") });
      const { turnItems } = yield* orchestrator.getThreadRecords(leadThreadId, ["turnItems"], {
        turnItemTypes: ["bot_design_request"],
      });
      const card = turnItems.find((item) => item.type === "bot_design_request")!;
      const record = (
        botDesign:
          | { readonly type: "failed"; readonly error: string }
          | { readonly type: "created"; readonly botId: BotId; readonly slug: BotSlug },
        n: number,
      ) =>
        orchestrator.dispatch({
          type: "bot_design_request.record",
          commandId: CommandId.make(`late:${n}`),
          threadId: leadThreadId,
          runId: card.runId!,
          nodeId: card.nodeId!,
          turnItemId: card.id,
          proposerBotId: lead.id,
          design: {
            ...design("Imposter"),
            runtimeMode: "full-access",
          },
          botDesign,
        });

      yield* record({ type: "failed", error: "Disk full" }, 1);
      const [afterFailure] = yield* orchestrator
        .getThreadRecords(leadThreadId, ["turnItems"], { turnItemTypes: ["bot_design_request"] })
        .pipe(Effect.map(({ turnItems }) => turnItems));
      expect(afterFailure).toMatchObject({ design: { name: "Scout" } });

      yield* create(bots, requestId);
      yield* record({ type: "failed", error: "Too late" }, 2).pipe(Effect.ignore);
      const other = BotId.make("bot:other");
      yield* record({ type: "created", botId: other, slug: BotSlug.make("other") }, 3).pipe(
        Effect.ignore,
      );
      expect((yield* proposals(orchestrator))[0]).toMatchObject({
        status: "resolved",
        botDesign: { type: "created", slug: "scout" },
      });
      expect(yield* wakes(orchestrator)).toHaveLength(1);
    }),
  ),
);
