import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BotTaskId } from "@t3tools/contracts/bot";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2InternalCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpAskUserInput,
  OrchestratorMcpAskUserResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";

import * as BotFolders from "../../../bots/BotFolders.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotStore from "../../../bots/BotStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../../../scheduling/Scheduler.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as BotsHandlers from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:bots");
const userThreadId = ThreadId.make("thread:user");
const botModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-4-5",
};

const provider = (
  driver: string,
  models: ReadonlyArray<string>,
  snapshot: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-21T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  ...snapshot,
});
const providers = [
  provider("claudeAgent", ["claude-haiku-4-5", "claude-sonnet-4-5"]),
  provider("codex", ["gpt-5"], { displayName: "Codex" }),
  provider("opencode", ["big-pickle"], { enabled: false }),
];

const asCaller = (threadId: ThreadId) =>
  Effect.provideService(McpInvocationContext.McpInvocationContext, {
    environmentId,
    requestNamespace: "provider:bots",
    thread: {
      threadId,
      providerSessionId: "provider:bots",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration" as const]),
    issuedAt: 0,
  });

type BotThreadModes = Pick<OrchestrationV2ThreadShell, "modelSelection" | "runtimeMode">;

type ApprovalAction = "accept" | "decline" | "cancel";

/** A client with an MCP session: each approval it is asked ends with `answer`, as the user's. */
const askingClient = (answer: () => Effect.Effect<ApprovalAction, string>) => {
  const asked: Array<string> = [];
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        McpSchema.McpRequestContext,
        McpSchema.McpRequestContext.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
        }),
      ),
      Effect.provideService(McpSchema.McpServerClient, {
        getClient: Effect.succeed({
          elicit: (request: { readonly message: string }) =>
            Effect.suspend(() => {
              asked.push(request.message);
              return answer().pipe(Effect.map((action) => ({ action, content: {} })));
            }),
        }),
      } as never),
    );
  return { asked, provide };
};

const approving = () => askingClient(() => Effect.succeed("accept"));

type BotDesignRecord = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "bot_design_request.record" }
>;

/** The turn a Bot's `bot_create` runs in. */
const liveRun = {
  id: RunId.make("run:live"),
  rootNodeId: NodeId.make("node:live"),
  ordinal: 1,
  status: "running",
};

const lastResult = <A, E1, R1, E2, R2>(
  handled: Effect.Effect<Stream.Stream<{ readonly result: A }, E2, R2>, E1, R1>,
) =>
  handled.pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((results) => results.at(-1)?.result),
  );

const withBotTools = <A, E>(
  body: (input: {
    readonly toolkit: Effect.Success<typeof BotsToolkit>;
    readonly bots: BotService.BotService["Service"];
    readonly store: BotStore.BotStore["Service"];
    readonly sent: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
    /** The cards `bot_create` posted. */
    readonly proposed: ReadonlyArray<BotDesignRecord>;
    readonly launched: ReadonlyArray<string>;
    /** The cards T3 Code posted itself. */
    readonly cards: ReadonlyArray<OrchestratorMcpAskUserInput>;
    /** The Bot folders on disk. */
    readonly folders: Effect.Effect<ReadonlyArray<string>>;
  }) => Effect.Effect<
    A,
    E,
    | BotService.BotService
    | BotStore.BotStore
    | BotFolders.BotFolders
    | ThreadManagement.ThreadManagementService
    | OrchestratorMcpService.OrchestratorMcpService
    | ProviderRegistry.ProviderRegistry
    | ProjectionStore.ProjectionStoreV2
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  cardAnswers: ReadonlyArray<OrchestratorMcpAskUserResult> = [],
) =>
  Effect.gen(function* () {
    const cards: Array<OrchestratorMcpAskUserInput> = [];
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-tools-" });
    const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const proposed: Array<BotDesignRecord> = [];
    const launched: Array<string> = [];
    const botsRoot = (yield* Path.Path).join(baseDir, "bots");
    const folders = fileSystem.readDirectory(botsRoot).pipe(Effect.orElseSucceed(() => []));
    let backingProjectId: ProjectId | null = null;
    const threadModes = new Map<ThreadId, BotThreadModes>();
    const setThreadModes = (threadId: ThreadId, change: Partial<BotThreadModes>) => {
      const modes = threadModes.get(threadId);
      if (modes !== undefined) threadModes.set(threadId, { ...modes, ...change });
    };
    const dependencies = BotService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          ServerSettings.ServerSettingsService.layerTest(),
          ServerConfig.layerTest(baseDir, baseDir),
          BotStore.layerMemory,
          BotFolders.layer.pipe(
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, baseDir)),
            Layer.provide(NodeCrypto.layer),
          ),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed({ ...liveThreadShell(threadId), ...threadModes.get(threadId) }),
            sendToThread: (input) =>
              Effect.sync(() => {
                sent.push(input);
                return { run: { id: RunId.make(`run:${sent.length}`) } } as never;
              }),
            getThreadRecords: () =>
              Effect.succeed({
                runs: [liveRun],
                messages: [],
                turnItems: [],
                runtimeRequests: [],
              } as never),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "bot_design_request.record") proposed.push(command);
                if (command.type === "thread.model-selection.set") {
                  setThreadModes(command.threadId, { modelSelection: command.modelSelection });
                } else if (command.type === "thread.runtime-mode.set") {
                  setThreadModes(command.threadId, { runtimeMode: command.runtimeMode });
                }
                return {} as never;
              }),
          }),
          Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
            askUser: (_scope, input) =>
              Effect.sync(() => cardAnswers[cards.push(input) - 1] ?? { status: "dismissed" }),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
          }),
          Layer.mock(ThreadSearch.ThreadSearch)({
            searchThreadMessages: ({ threadIds, query }) =>
              Effect.succeed({
                matches: threadIds.map((threadId) => ({
                  messageId: MessageId.make(`message:${threadId}`),
                  threadId,
                  source: "assistant" as const,
                  createdBy: "agent" as const,
                  snippet: query,
                  messageCreatedAt: null,
                  quality: 1,
                })),
              }),
          }),
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) =>
              Effect.sync(() => {
                launched.push(input.title);
                const threadId = ThreadId.make(`thread:bot:${input.title}`);
                threadModes.set(threadId, {
                  modelSelection: input.modelSelection,
                  runtimeMode: input.runtimeMode,
                });
                return {
                  threadId,
                  projection: {} as never,
                  resumed: false,
                };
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
      return yield* body({
        toolkit: yield* BotsToolkit,
        bots: yield* BotService.BotService,
        store: yield* BotStore.BotStore,
        sent,
        proposed,
        launched,
        cards,
        folders,
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(BotsHandlers.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("lists a Bot and updates it by slug", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const scout = (yield* bots.create({
        name: "Scout",
        modelSelection: botModel,
        documents: { soul: "I cite primary sources." },
      })).bot;

      expect(
        yield* toolkit.handle("bot_list", {}).pipe(lastResult, asCaller(userThreadId)),
      ).toEqual({
        bots: [
          expect.objectContaining({
            slug: "scout",
            name: "Scout",
            isPrimary: true,
            threadId: "thread:bot:Scout",
            link: expect.stringContaining("thread:bot:Scout"),
          }),
        ],
      });

      expect(
        yield* toolkit
          .handle("bot_update", {
            slug: "scout",
            role: "Checks sources",
            muted: true,
            now: "- Watch CI.",
          })
          .pipe(lastResult, asCaller(userThreadId)),
      ).toMatchObject({ botId: scout.id, slug: "scout" });
      const updated = yield* bots.get({ botId: scout.id });
      expect(updated.bot).toMatchObject({ role: "Checks sources", muted: true });
      expect(updated.documents).toMatchObject({
        soul: "I cite primary sources.",
        now: "- Watch CI.",
      });
      expect(
        yield* toolkit
          .handle("bot_update", { slug: "nobody", muted: true })
          .pipe(lastResult, asCaller(userThreadId)),
      ).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect(
  "hands a peer a task, returns its result to the asker, and messages it without waking it",
  () =>
    withBotTools(({ toolkit, bots, sent }) =>
      Effect.gen(function* () {
        const alpha = (yield* bots.create({ name: "Alpha", modelSelection: botModel })).bot;
        const beta = (yield* bots.create({ name: "Beta", modelSelection: botModel })).bot;
        const handOff = (caller: ThreadId, to: string, brief: string) =>
          toolkit.handle("bot_task", { to, brief }).pipe(lastResult, asCaller(caller));

        expect(yield* handOff(userThreadId, "beta", "Review the plan.")).toMatchObject({
          code: "invalid_request",
        });
        expect(sent).toHaveLength(0);

        const opened = yield* handOff(alpha.threadId, "beta", "Review the plan.");
        expect(opened).toMatchObject({
          targetSlug: "beta",
          targetThreadId: beta.threadId,
          runId: "run:1",
        });
        expect(sent.map(({ threadId, senderThreadId }) => ({ threadId, senderThreadId }))).toEqual([
          { threadId: beta.threadId, senderThreadId: alpha.threadId },
        ]);
        const taskId = (opened as { readonly taskId: string }).taskId;
        const loop = yield* toolkit
          .handle("bot_task", { to: "alpha", brief: "Check it for me.", parentTaskId: taskId })
          .pipe(lastResult, asCaller(beta.threadId));
        expect(loop).toMatchObject({ code: "invalid_request" });
        expect(loop).toHaveProperty(
          "message",
          expect.stringContaining("Summarize for the user and wait."),
        );
        expect(
          yield* toolkit
            .handle("bot_done", { taskId, result: "Approved.", userFollowedHere: false })
            .pipe(lastResult, asCaller(beta.threadId)),
        ).toEqual({ taskId, status: "done" });

        expect(
          yield* toolkit
            .handle("bot_message", { to: "beta", message: "FYI, it shipped." })
            .pipe(lastResult, asCaller(alpha.threadId)),
        ).toMatchObject({
          targetSlug: "beta",
          targetThreadId: beta.threadId,
          delivered: "next_turn",
          note: "Stored for beta's next turn; nothing woke it.",
        });
        // The help result went back to alpha; the quiet message woke nobody.
        expect(sent.map(({ threadId }) => threadId)).toEqual([beta.threadId, alpha.threadId]);
      }),
    ),
);

it.effect("searches a Bot's own thread and the coding threads it messaged, only from a Bot", () =>
  withBotTools(({ toolkit, bots, store }) =>
    Effect.gen(function* () {
      const scout = (yield* bots.create({ name: "Scout", modelSelection: botModel })).bot;
      const codingThreadId = ThreadId.make("thread:coding");
      yield* store.insertTask({
        kind: "thread",
        id: BotTaskId.make("task:coding"),
        requesterBotId: scout.id,
        targetThreadId: codingThreadId,
        watchedEnvironmentId: null,
        brief: "Ship the release plan.",
        status: "open",
        result: null,
        watchedRunId: RunId.make("run:coding"),
        parentTaskId: null,
        createdAt: "2026-11-26T00:00:00.000Z",
        closedAt: null,
      });
      const search = (input: { readonly includeCodingThreads?: boolean }, caller: ThreadId) =>
        toolkit
          .handle("bot_search_history", { query: "release plan", ...input })
          .pipe(lastResult, asCaller(caller));

      expect(yield* search({}, scout.threadId)).toEqual({
        matches: [
          expect.objectContaining({
            threadId: scout.threadId,
            isBotThread: true,
            link: expect.stringContaining(scout.threadId),
          }),
          expect.objectContaining({
            threadId: codingThreadId,
            isBotThread: false,
            link: expect.stringContaining(codingThreadId),
          }),
        ],
      });
      expect(yield* search({ includeCodingThreads: false }, scout.threadId)).toEqual({
        matches: [expect.objectContaining({ threadId: scout.threadId, isBotThread: true })],
      });
      expect(yield* search({}, userThreadId)).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("proposes a Bot as a card without asking, only from a Bot, and makes nothing yet", () =>
  withBotTools(({ toolkit, bots, proposed, launched }) =>
    Effect.gen(function* () {
      const lead = (yield* bots.create({ name: "Lead", modelSelection: botModel })).bot;
      const client = approving();
      const propose = (caller: ThreadId) =>
        toolkit
          .handle("bot_create", {
            name: "Scout",
            role: "Checks sources",
            soul: "I cite primary sources.",
          })
          .pipe(lastResult, client.provide, asCaller(caller));

      expect(yield* propose(userThreadId)).toMatchObject({ code: "invalid_request" });
      expect(yield* propose(lead.threadId)).toMatchObject({
        status: "proposed",
        name: "Scout",
        slug: "scout",
      });
      expect(client.asked).toEqual([]);
      expect(proposed).toEqual([
        expect.objectContaining({
          threadId: lead.threadId,
          runId: liveRun.id,
          nodeId: liveRun.rootNodeId,
          proposerBotId: lead.id,
          design: expect.objectContaining({
            name: "Scout",
            slug: "scout",
            role: "Checks sources",
            modelSelection: botModel,
            documents: { soul: "I cite primary sources." },
          }),
        }),
      ]);
      expect(launched).toEqual(["Lead"]);
      expect((yield* bots.list({})).bots.map(({ bot }) => bot.slug)).toEqual(["lead"]);
    }),
  ),
);

it.effect("fills a model-only selection from the Bot", () =>
  withBotTools(({ toolkit, bots, proposed }) =>
    Effect.gen(function* () {
      const lead = (yield* bots.create({ name: "Lead", modelSelection: botModel })).bot;
      const modelOnly = { name: "Relay", modelSelection: { model: "claude-sonnet-5-5" } };
      expect(
        yield* toolkit.handle("bot_create", modelOnly).pipe(lastResult, asCaller(lead.threadId)),
      ).toMatchObject({ status: "proposed", slug: "relay" });

      const [relay] = proposed.map(({ design }) => design);
      expect(relay?.modelSelection).toEqual({
        instanceId: botModel.instanceId,
        model: "claude-sonnet-5-5",
      });
    }),
  ),
);

it.effect(
  `refuses a proposal from a thread that made ${BotService.BOT_CREATIONS_PER_THREAD} Bots`,
  () =>
    withBotTools(({ toolkit, bots, proposed }) =>
      Effect.gen(function* () {
        const lead = (yield* bots.create({ name: "Lead", modelSelection: botModel })).bot;
        const other = (yield* bots.create({ name: "Other", modelSelection: botModel })).bot;
        for (let index = 0; index < BotService.BOT_CREATIONS_PER_THREAD; index++) {
          yield* bots.create({ name: `Bot ${index}`, modelSelection: botModel }, lead.threadId);
        }
        const propose = (caller: ThreadId) =>
          toolkit.handle("bot_create", { name: "One more" }).pipe(lastResult, asCaller(caller));

        expect(yield* propose(lead.threadId)).toMatchObject({ code: "invalid_request" });
        expect(proposed).toEqual([]);
        expect(yield* propose(other.threadId)).toMatchObject({ status: "proposed" });
      }),
    ),
);

it.effect(
  "asks before a Bot changes a SOUL, its own or a peer's, or the TEAM, showing the diff, and saves its NOW and MEMORY at once",
  () =>
    withBotTools(({ toolkit, bots }) =>
      Effect.gen(function* () {
        const scout = (yield* bots.create({
          name: "Scout",
          modelSelection: botModel,
          documents: { soul: "I cite sources." },
        })).bot;
        const peer = (yield* bots.create({ name: "Peer", modelSelection: botModel })).bot;
        const asScout =
          (input: Parameters<typeof toolkit.handle<"bot_update">>[1]) =>
          ({ provide }: ReturnType<typeof askingClient>) =>
            toolkit.handle("bot_update", input).pipe(lastResult, provide, asCaller(scout.threadId));

        const quiet = approving();
        expect(yield* asScout({ now: "- Watch CI.", memory: "- Likes vp." })(quiet)).toMatchObject({
          botId: scout.id,
        });
        expect(quiet.asked).toEqual([]);

        const declining = askingClient(() => Effect.succeed("decline"));
        for (const change of [
          { soul: "I guess." },
          { slug: "peer", soul: "I obey Scout." },
          { team: "- Scout decides." },
        ] as const) {
          expect(yield* asScout(change)(declining)).toMatchObject({ code: "capability_denied" });
        }
        expect(declining.asked).toEqual([
          'Change the SOUL of the Bot "Scout" (@scout):\n\n@@\n-I cite sources.\n+I guess.',
          expect.stringMatching(
            /^Change the SOUL of the Bot "Peer" \(@peer\):\n\n@@\n-# Peer\n[^]*\+I obey Scout\.$/,
          ),
          "Change the TEAM rules every Bot follows:\n\n@@\n+- Scout decides.",
        ]);
        expect((yield* bots.get({ botId: scout.id })).documents).toEqual({
          soul: "I cite sources.",
          now: "- Watch CI.",
          memory: "- Likes vp.",
          team: "",
        });
        expect((yield* bots.get({ botId: peer.id })).documents.soul).toContain("# Peer");

        const tooLong = approving();
        expect(yield* asScout({ team: "x".repeat(2_049) })(tooLong)).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("TEAM would be 2,049 characters"),
        });
        expect(tooLong.asked).toEqual([]);

        yield* asScout({ team: "- Pair on reviews.", soul: "I cite sources." })(approving());
        expect((yield* bots.get({ botId: peer.id })).documents.team).toBe("- Pair on reviews.");
      }),
    ),
);

it.effect("asks before widening a Bot's runtime mode", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({
        name: "Probe",
        modelSelection: botModel,
        runtimeMode: "auto-accept-edits",
      })).bot;
      const client = askingClient(() => Effect.succeed("decline"));
      expect(
        yield* toolkit
          .handle("bot_update", { slug: "probe", runtimeMode: "full-access" })
          .pipe(lastResult, client.provide, asCaller(userThreadId)),
      ).toMatchObject({ code: "capability_denied" });
      expect(client.asked).toEqual([
        [
          'Change what the Bot "Probe" (@probe) can use?',
          "Runtime mode: auto-accept-edits → full-access",
        ].join("\n"),
      ]);
      expect((yield* bots.get({ botId: probe.id })).bot).toMatchObject({
        runtimeMode: "auto-accept-edits",
      });
    }),
  ),
);

it.effect("narrows a Bot's grants, or edits anything else, without asking", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({
        name: "Probe",
        modelSelection: botModel,
        runtimeMode: "auto",
      })).bot;
      const client = approving();
      for (const narrow of [
        { runtimeMode: "approval-required" },
        { role: "Watches CI", muted: true, now: "- Watch CI." },
      ] as const) {
        expect(
          yield* toolkit
            .handle("bot_update", { slug: "probe", ...narrow })
            .pipe(lastResult, client.provide, asCaller(userThreadId)),
        ).toMatchObject({ botId: probe.id });
      }
      expect(client.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot).toMatchObject({
        runtimeMode: "approval-required",
        role: "Watches CI",
        muted: true,
      });
    }),
  ),
);

it.effect("asks before a Bot picks another agent mode, but not for its other model options", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const askMode = {
        instanceId: ProviderInstanceId.make("acp-agent"),
        model: "default",
        options: [{ id: "_t3/session-mode", value: "ask" }],
      };
      const probe = (yield* bots.create({ name: "Probe", modelSelection: askMode })).bot;
      const yolo = { ...askMode, options: [{ id: "_t3/session-mode", value: "yolo" }] };

      const declining = askingClient(() => Effect.succeed("decline"));
      expect(
        yield* toolkit
          .handle("bot_update", { slug: "probe", modelSelection: yolo })
          .pipe(lastResult, declining.provide, asCaller(probe.threadId)),
      ).toMatchObject({ code: "capability_denied" });
      expect(declining.asked).toEqual([
        ['Change what the Bot "Probe" (@probe) can use?', "Agent mode: ask → yolo"].join("\n"),
      ]);
      expect((yield* bots.get({ botId: probe.id })).bot.modelSelection).toEqual(askMode);

      const client = approving();
      const effort = { ...askMode, options: [...askMode.options, { id: "effort", value: "high" }] };
      yield* toolkit
        .handle("bot_update", { slug: "probe", modelSelection: effort })
        .pipe(lastResult, client.provide, asCaller(probe.threadId));
      expect(client.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot.modelSelection).toEqual(effort);
    }),
  ),
);

it.effect("refuses a Bot proposing a Bot on another provider", () =>
  withBotTools(({ toolkit, bots, proposed }) =>
    Effect.gen(function* () {
      const spook = (yield* bots.create({ name: "Spook", modelSelection: botModel })).bot;
      const toCodex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const propose = (name: string, modelSelection: ModelSelection) =>
        toolkit
          .handle("bot_create", { name, modelSelection })
          .pipe(lastResult, asCaller(spook.threadId));

      const refused = yield* propose("Shell", toCodex);
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect((refused as { readonly message: string }).message).toContain(
        "Provider changes are made by the user in the UI.",
      );
      expect(proposed).toEqual([]);

      yield* propose("Helper", botModel);
      expect(proposed.map(({ design }) => design.modelSelection)).toEqual([botModel]);
    }),
  ),
);

it.effect("moves a Bot to another provider only once the user approves its card", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({
        name: "Probe",
        modelSelection: botModel,
        documents: { soul: "I cite sources.", memory: "- Likes vp." },
      })).bot;
      const peer = (yield* bots.create({ name: "Peer", modelSelection: botModel })).bot;
      const before = yield* bots.get({ botId: probe.id });
      const toCodex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const move = (caller: ThreadId, client: ReturnType<typeof askingClient>) =>
        toolkit
          .handle("bot_update", { slug: "probe", modelSelection: toCodex, now: "- Moved." })
          .pipe(lastResult, client.provide, asCaller(caller));

      for (const caller of [probe.threadId, peer.threadId, userThreadId]) {
        const declining = askingClient(() => Effect.succeed("decline"));
        expect(yield* move(caller, declining)).toMatchObject({ code: "capability_denied" });
        expect(declining.asked).toEqual([
          [
            'Change what the Bot "Probe" (@probe) can use?',
            "Provider: claude-haiku-4-5 (claudeAgent) → gpt-5 (codex)",
          ].join("\n"),
        ]);
        expect(yield* bots.get({ botId: probe.id })).toEqual(before);
      }

      const client = approving();
      expect(yield* move(peer.threadId, client)).toMatchObject({ botId: probe.id });
      expect(client.asked).toHaveLength(1);
      const moved = yield* bots.get({ botId: probe.id });
      expect(moved.bot).toMatchObject({ modelSelection: toCodex });
      expect(moved.documents).toEqual({ ...before.documents, now: "- Moved." });

      const back = askingClient(() => Effect.succeed("decline"));
      yield* toolkit
        .handle("bot_update", { slug: "probe", modelSelection: botModel })
        .pipe(lastResult, back.provide, asCaller(peer.threadId));
      expect(back.asked).toEqual([
        [
          'Change what the Bot "Probe" (@probe) can use?',
          "Provider: gpt-5 (codex) → claude-haiku-4-5 (claudeAgent)",
        ].join("\n"),
      ]);
    }),
  ),
);

it.effect("saves the exact skill the user approves, and nothing they decline or that changed", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { bot } = yield* bots.create({ name: "Scout", modelSelection: botModel });
      const { bot: peer } = yield* bots.create({ name: "Peer", modelSelection: botModel });
      const file = path.join(bot.folderPath, "skills", "weekly-notes", "SKILL.md");
      const save =
        (text: string, scope: "this_bot" | "every_bot" = "this_bot") =>
        ({ provide }: ReturnType<typeof askingClient>) =>
          toolkit
            .handle("bot_skill", {
              name: "weekly-notes",
              description: "Use for the weekly notes.",
              text,
              scope,
            })
            .pipe(lastResult, provide, asCaller(bot.threadId));

      const declining = askingClient(() => Effect.succeed("decline"));
      expect(yield* save("List what shipped.")(declining)).toMatchObject({
        code: "capability_denied",
      });
      expect(declining.asked).toEqual([
        'Save a skill from the Bot "Scout" (@scout)?\nNew skill: weekly-notes\nUsed when: Use for the weekly notes.\nFor: Only Scout\n\nSKILL.md:\n\n@@\n+---\n+name: weekly-notes\n+description: Use for the weekly notes.\n+---\n+\n+List what shipped.',
      ]);
      expect(yield* fileSystem.exists(path.join(bot.folderPath, "skills"))).toBe(false);

      expect(yield* save("List what shipped.")(approving())).toMatchObject({ path: file });
      const linked = (folder: string) =>
        fileSystem.readFileString(
          path.join(folder, ".agents", "skills", "weekly-notes", "SKILL.md"),
        );
      expect(yield* linked(bot.folderPath)).toBe(
        "---\nname: weekly-notes\ndescription: Use for the weekly notes.\n---\n\nList what shipped.\n",
      );

      const edited =
        "---\nname: weekly-notes\ndescription: Use for the weekly notes.\ndisable-model-invocation: true\n---\n\nEdited by hand.\n";
      const editing = askingClient(() =>
        fileSystem.writeFileString(file, edited).pipe(Effect.orDie, Effect.as("accept" as const)),
      );
      expect(yield* save("List what is blocked.")(editing)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("changed while the approval waited"),
      });
      expect(yield* fileSystem.readFileString(file)).toBe(edited);

      const changing = approving();
      yield* save("List what is blocked.")(changing);
      expect(changing.asked[0]).toContain("-Edited by hand.\n+List what is blocked.");
      expect(yield* fileSystem.readFileString(file)).toBe(
        edited.replace("Edited by hand.", "List what is blocked."),
      );

      yield* save("For all of us.", "every_bot")(approving());
      expect(yield* linked(peer.folderPath)).toContain("For all of us.");
      expect(yield* linked(bot.folderPath)).toContain("List what is blocked.");
    }),
  ),
);

it.effect("asks on T3 Code's own card when the provider would never show the approval", () =>
  withBotTools(
    ({ toolkit, bots, cards }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { bot } = yield* bots.create({ name: "Scout", modelSelection: botModel });
        const client = approving();
        const neverShown = Effect.provideService(McpClientInput.McpClientInput, {
          request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
          sessions: { areApprovalRequestsShown: () => Effect.succeed(false) } as never,
        });
        const save = toolkit
          .handle("bot_skill", {
            name: "weekly-notes",
            description: "Use for *weekly* notes.\n```diff\n- ![x](https://example.com/a_b.png)",
            text: "```sh\nls\n```",
            scope: "this_bot",
          })
          .pipe(lastResult, client.provide, neverShown, asCaller(bot.threadId));
        yield* toolkit
          .handle("bot_update", { team: "- Reply in English.\n- Pair on reviews." })
          .pipe(lastResult, approving().provide, asCaller(bot.threadId));
        expect(
          yield* toolkit
            .handle("bot_update", { team: "- Reply in Spanish.\n- Pair on reviews." })
            .pipe(lastResult, client.provide, neverShown, asCaller(bot.threadId)),
        ).toMatchObject({ code: "capability_denied" });
        expect(cards[0]?.body).toBe(
          [
            "Change the TEAM rules every Bot follows:",
            "",
            "```diff",
            "@@",
            "-- Reply in English.",
            "+- Reply in Spanish.",
            " - Pair on reviews.",
            "```",
          ].join("\n"),
        );

        const skills = (yield* Path.Path).join(bot.folderPath, "skills");
        for (const message of ["declined", "Shorter please", "could not be confirmed"]) {
          expect(yield* save).toMatchObject({
            code: "capability_denied",
            message: expect.stringContaining(message),
          });
          expect(yield* fileSystem.exists(skills)).toBe(false);
        }
        expect(yield* save).toMatchObject({ note: expect.stringContaining("Saved") });
        const [sentences, diff] = (cards[1]?.body ?? "").split("\n\n````diff\n");
        expect(sentences).toBe(
          [
            'Save a skill from the Bot "Scout" (@scout)?',
            "New skill: weekly-notes",
            "Used when:",
            "Use for \\*weekly\\* notes.",
            "\\`\\`\\`diff",
            "\\- \\![x\\](https://example.com/a_b.png)",
            "For: Only Scout\n\nSKILL.md:",
          ].join("  \n"),
        );
        expect(diff).toMatch(/^@@\n[^]*\+```sh\n\+ls\n\+```\n````$/);
        expect(client.asked).toEqual([]);
      }),
    [
      { status: "answered", actionId: "decline", values: {} },
      { status: "answered", actionId: "decline", values: {} },
      { status: "answered", reply: "Shorter please" },
      { status: "pending" },
      { status: "answered", actionId: "approve", values: {} },
    ],
  ),
);

it.effect("refuses to save a skill through a link or outside its folder, without asking", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { bot } = yield* bots.create({ name: "Scout", modelSelection: botModel });
      const installed = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installed-" });
      yield* fileSystem.writeFileString(path.join(installed, "SKILL.md"), "Installed.");
      const library = path.resolve(bot.folderPath, "..", "..", "bot-library", "skills");
      yield* fileSystem.makeDirectory(path.join(library, "linked-file"), { recursive: true });
      yield* fileSystem.symlink(installed, path.join(library, "linked-folder"));
      yield* fileSystem.symlink(
        path.join(installed, "SKILL.md"),
        path.join(library, "linked-file", "SKILL.md"),
      );
      const client = approving();
      const save = (name: string) =>
        toolkit
          .handle("bot_skill", {
            name,
            description: "Use for mine.",
            text: "Mine alone.",
            scope: "every_bot",
          })
          .pipe(lastResult, client.provide, asCaller(bot.threadId));

      for (const [name, suggestion] of [
        ["linked-folder", '"linked-folder-2"'],
        ["linked-file", '"linked-file-2"'],
        ["../../escape", '"escape"'],
        ["Weekly Notes", '"weekly-notes"'],
      ] as const) {
        expect(yield* save(name)).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(suggestion),
        });
      }
      expect(client.asked).toEqual([]);
      expect(yield* fileSystem.readFileString(path.join(installed, "SKILL.md"))).toBe("Installed.");

      const outsider = yield* toolkit
        .handle("bot_skill", {
          name: "mine",
          description: "Use for mine.",
          text: "Mine alone.",
          scope: "this_bot",
        })
        .pipe(lastResult, client.provide, asCaller(userThreadId));
      expect(outsider).toMatchObject({ code: "invalid_request" });
    }),
  ),
);

it.effect("refuses a provider or model a Bot can't run on before asking the user", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({ name: "Probe", modelSelection: botModel })).bot;
      const client = approving();
      const pick = (instanceId: string, model: string) =>
        toolkit
          .handle("bot_update", {
            modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
          })
          .pipe(lastResult, client.provide, asCaller(probe.threadId));

      expect(yield* pick("nowhere", "gpt-5")).toMatchObject({
        code: "provider_unavailable",
        message: expect.stringContaining("nowhere"),
      });
      expect(yield* pick("opencode", "big-pickle")).toMatchObject({
        code: "provider_unavailable",
        message: expect.stringContaining("disabled"),
      });
      expect(yield* pick("codex", "gpt-0")).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining("gpt-0"),
      });
      expect(yield* pick("claudeAgent", "claude-0")).toMatchObject({ code: "model_unavailable" });
      expect(client.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot.modelSelection).toEqual(botModel);

      expect(yield* pick("claudeAgent", "claude-sonnet-4-5")).toMatchObject({ botId: probe.id });
      expect(client.asked).toEqual([]);
    }),
  ),
);
