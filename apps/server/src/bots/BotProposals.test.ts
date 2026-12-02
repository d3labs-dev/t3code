import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type BotCreateInput,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotFolders from "./BotFolders.ts";
import * as BotService from "./BotService.ts";
import * as BotStore from "./BotStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const leadThreadId = ThreadId.make("thread:lead");

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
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
          BotStore.layerMemory,
          BotFolders.layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, baseDir)),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
          ),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: (threadId, fields, filter) =>
              orchestrator.getThreadRecords(threadId, fields, filter),
            dispatch: (command) => orchestrator.dispatch(command),
            getThreadShell: (threadId) => orchestrator.getThreadShell(threadId),
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({}),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) =>
              Effect.succeed({
                threadId:
                  input.title === "Lead" ? leadThreadId : ThreadId.make(`thread:${input.title}`),
                projection: {} as never,
                resumed: false,
              }),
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

/** A message the user typed in the Lead's thread. */
const say = (text: string, n: number) => (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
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
        design: design("Scout", { role: "Checks sources", tools: ["Read"] }),
      });
      yield* create(bots, requestId);

      const scout = Option.getOrThrow(yield* bots.getBySlug("scout" as never));
      expect(scout).toMatchObject({ role: "Checks sources", tools: ["Read"] });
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

it.effect("hiding a card closes it as hidden and wakes nobody", () =>
  withLead(({ bots, orchestrator, lead }) =>
    Effect.gen(function* () {
      const { requestId } = yield* bots.propose({ proposer: lead, design: design("Scout") });
      yield* hide(orchestrator, requestId);

      expect(yield* proposals(orchestrator)).toEqual([
        {
          slug: "scout",
          status: "dismissed",
          botDesign: { type: "hidden" },
          changedFields: undefined,
        },
      ]);
      expect(yield* wakes(orchestrator)).toEqual([]);
      expect((yield* bots.list({})).bots).toHaveLength(1);
    }),
  ),
);

it.effect("a person's message withdraws only the proposals still waiting", () =>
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
        before[2],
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
