import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotTaskId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2InternalCommand,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as BotFolders from "../../../bots/BotFolders.ts";
import * as BotHarnessProfile from "../../../bots/BotHarnessProfile.ts";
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
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as BotsHandlers from "./handlers.ts";
import { BotsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:bots");
const userThreadId = ThreadId.make("thread:user");
const botModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-4-5",
};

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
    /** The Bot folders on disk. */
    readonly folders: Effect.Effect<ReadonlyArray<string>>;
  }) => Effect.Effect<
    A,
    E,
    | BotService.BotService
    | BotStore.BotStore
    | BotFolders.BotFolders
    | ThreadManagement.ThreadManagementService
    | ProviderRegistry.ProviderRegistry
    | ProjectionStore.ProjectionStoreV2
  >,
) =>
  Effect.gen(function* () {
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
            Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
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
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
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
  "hands a peer a task and closes it only as a Bot, and messages it without waking it",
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
            .handle("bot_done", { taskId, result: "Approved.", notify: "none" })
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
        expect(sent).toHaveLength(1);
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
            tools: ["Read", "WebSearch"],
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
            tools: ["Read", "WebSearch"],
            documents: { soul: "I cite primary sources." },
          }),
        }),
      ]);
      expect(launched).toEqual(["Lead"]);
      expect((yield* bots.list({})).bots.map(({ bot }) => bot.slug)).toEqual(["lead"]);
    }),
  ),
);

it.effect("fills a model-only selection from the Bot and never stores custom MCP servers", () =>
  withBotTools(({ toolkit, bots, proposed }) =>
    Effect.gen(function* () {
      const lead = (yield* bots.create({ name: "Lead", modelSelection: botModel })).bot;
      const withSecrets = {
        name: "Relay",
        modelSelection: { model: "claude-sonnet-5-5" },
        customMcpServers: { linear },
      };
      expect(
        yield* toolkit.handle("bot_create", withSecrets).pipe(lastResult, asCaller(lead.threadId)),
      ).toMatchObject({ status: "proposed", slug: "relay" });

      const [relay] = proposed.map(({ design }) => design);
      expect(relay?.modelSelection).toEqual({
        instanceId: botModel.instanceId,
        model: "claude-sonnet-5-5",
      });
      expect(relay).not.toHaveProperty("customMcpServers");
    }),
  ),
);

it.effect("refuses a Bot broader than the calling Bot, and caps omitted grants at its own", () =>
  withBotTools(({ toolkit, bots, proposed }) =>
    Effect.gen(function* () {
      const lead = (yield* bots.create({
        name: "Lead",
        modelSelection: botModel,
        tools: ["Read", "Grep"],
        mcpServerNames: ["github"],
      })).bot;
      const propose = (input: Parameters<typeof toolkit.handle<"bot_create">>[1]) =>
        toolkit.handle("bot_create", input).pipe(lastResult, asCaller(lead.threadId));

      for (const [input, outside] of [
        [{ name: "Wide", tools: ["Read", "Bash"] }, "Bash"],
        [{ name: "Wide", mcpServerNames: ["github", "linear"] }, "linear"],
      ] as const) {
        expect(yield* propose(input)).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining(outside),
        });
      }
      expect(proposed).toEqual([]);

      yield* propose({ name: "Narrow", mcpServerNames: ["github"] });
      expect(proposed.map(({ design }) => design)).toEqual([
        expect.objectContaining({ tools: ["Read", "Grep"], mcpServerNames: ["github"] }),
      ]);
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

const whatsapp = {
  type: "stdio",
  command: "npx",
  args: [
    "-y",
    "mcp-remote@0.14.3",
    "https://example/mcp?connection=x",
    "7351",
    "--transport",
    "http-only",
    "--silent",
  ],
  env: { WHATSAPP_TOKEN: "env-secret" },
} as const;
const linear = {
  type: "http",
  url: "https://mcp.linear.app/mcp",
  headers: { Authorization: "Bearer header-secret" },
} as const;

it.effect("asks before a Bot replaces its custom MCP servers, then stores them exactly", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const spook = (yield* bots.create({ name: "Spook", modelSelection: botModel })).bot;
      const reached = yield* Deferred.make<void>();
      const decided = yield* Deferred.make<ApprovalAction>();
      const client = askingClient(() =>
        Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(decided))),
      );
      const updating = yield* toolkit
        .handle("bot_update", { slug: "spook", customMcpServers: { whatsapp, linear } })
        .pipe(lastResult, client.provide, asCaller(spook.threadId), Effect.forkChild);
      yield* Deferred.await(reached);

      expect(client.asked).toEqual([
        [
          'Change what the Bot "Spook" (@spook) can use?',
          "Custom MCP servers:",
          "- whatsapp (stdio): npx -y mcp-remote@0.14.3 https://example/mcp?connection=x 7351 --transport http-only --silent",
          "  env: WHATSAPP_TOKEN=••••",
          "- linear (http): https://mcp.linear.app/mcp",
          "  headers: Authorization=••••",
        ].join("\n"),
      ]);
      expect((yield* bots.get({ botId: spook.id })).bot.customMcpServers).toEqual({});

      yield* Deferred.succeed(decided, "accept");
      const saved = yield* Fiber.join(updating);
      const listed = yield* toolkit
        .handle("bot_list", {})
        .pipe(lastResult, asCaller(spook.threadId));
      for (const output of [saved, listed]) {
        expect(JSON.stringify(output)).not.toMatch(/env-secret|header-secret/);
      }
      expect((yield* bots.get({ botId: spook.id })).bot.customMcpServers).toEqual({
        whatsapp,
        linear,
      });
      const profile = Option.getOrThrow(
        yield* BotHarnessProfile.resolveBotHarnessProfile(spook.threadId),
      );
      expect(profile.mcpServers).toEqual({ whatsapp, linear });
    }),
  ),
);

it.effect("keeps a Bot's custom MCP servers when the user declines or the request expires", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const spook = (yield* bots.create({
        name: "Spook",
        modelSelection: botModel,
        customMcpServers: { linear },
      })).bot;
      const refusals = [
        askingClient(() => Effect.succeed("decline")).provide,
        askingClient(() => Effect.succeed("cancel")).provide,
        askingClient(() => Effect.fail("request timed out")).provide,
        // A client without elicitation cannot show the user anything.
        <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      ];
      for (const provide of refusals) {
        for (const customMcpServers of [{ whatsapp }, {}]) {
          const refused = yield* toolkit
            .handle("bot_update", { slug: "spook", role: "Changed", customMcpServers })
            .pipe(lastResult, provide, asCaller(userThreadId));
          expect(refused).toMatchObject({ code: "capability_denied" });
          expect(JSON.stringify(refused)).not.toContain("header-secret");
        }
      }
      expect((yield* bots.get({ botId: spook.id })).bot).toMatchObject({
        role: "",
        customMcpServers: { linear },
      });
    }),
  ),
);

it.effect(
  "asks before a Bot widens its own tools, and changes nothing when the user declines",
  () =>
    withBotTools(({ toolkit, bots }) =>
      Effect.gen(function* () {
        const probe = (yield* bots.create({
          name: "Probe",
          modelSelection: botModel,
          tools: ["Read", "Grep"],
        })).bot;
        const widen = { slug: "probe", tools: ["Read", "Grep", "Bash"] };

        const declining = askingClient(() => Effect.succeed("decline"));
        expect(
          yield* toolkit
            .handle("bot_update", widen)
            .pipe(lastResult, declining.provide, asCaller(probe.threadId)),
        ).toMatchObject({ code: "capability_denied" });
        expect(declining.asked).toEqual([
          [
            'Change what the Bot "Probe" (@probe) can use?',
            "Tools: Read, Grep → Read, Grep, Bash (adds Bash)",
          ].join("\n"),
        ]);
        expect((yield* bots.get({ botId: probe.id })).bot.tools).toEqual(["Read", "Grep"]);

        yield* toolkit
          .handle("bot_update", widen)
          .pipe(lastResult, approving().provide, asCaller(probe.threadId));
        expect((yield* bots.get({ botId: probe.id })).bot.tools).toEqual(["Read", "Grep", "Bash"]);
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

it.effect("refuses an approved TEAM change when another change saved the TEAM meanwhile", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const scout = (yield* bots.create({ name: "Scout", modelSelection: botModel })).bot;
      const reached = yield* Deferred.make<void>();
      const decided = yield* Deferred.make<ApprovalAction>();
      const slow = askingClient(() =>
        Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(decided))),
      );
      const stale = yield* toolkit
        .handle("bot_update", { slug: "scout", team: "- Rule B." })
        .pipe(lastResult, slow.provide, asCaller(scout.threadId), Effect.forkChild);
      yield* Deferred.await(reached);

      yield* toolkit
        .handle("bot_update", { slug: "scout", team: "- Rule A." })
        .pipe(lastResult, approving().provide, asCaller(scout.threadId));
      yield* Deferred.succeed(decided, "accept");

      expect(yield* Fiber.join(stale)).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("changed while the user was deciding"),
      });
      expect((yield* bots.get({ botId: scout.id })).documents.team).toBe("- Rule A.");
    }),
  ),
);

it.effect("asks before widening a Bot's MCP servers or runtime mode", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({
        name: "Probe",
        modelSelection: botModel,
        runtimeMode: "auto-accept-edits",
        mcpServerNames: ["github"],
      })).bot;
      const client = askingClient(() => Effect.succeed("decline"));
      for (const widen of [
        { mcpServerNames: ["github", "linear"] },
        { runtimeMode: "full-access" },
      ] as const) {
        expect(
          yield* toolkit
            .handle("bot_update", { slug: "probe", ...widen })
            .pipe(lastResult, client.provide, asCaller(userThreadId)),
        ).toMatchObject({ code: "capability_denied" });
      }
      expect(client.asked).toEqual([
        [
          'Change what the Bot "Probe" (@probe) can use?',
          "MCP servers: github → github, linear (adds linear)",
        ].join("\n"),
        [
          'Change what the Bot "Probe" (@probe) can use?',
          "Runtime mode: auto-accept-edits → full-access",
        ].join("\n"),
      ]);
      expect((yield* bots.get({ botId: probe.id })).bot).toMatchObject({
        runtimeMode: "auto-accept-edits",
        mcpServerNames: ["github"],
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
        tools: ["Read", "Grep"],
        mcpServerNames: ["github", "linear"],
      })).bot;
      const client = approving();
      for (const narrow of [
        { tools: ["Read"], mcpServerNames: ["github"], runtimeMode: "approval-required" },
        { tools: ["Read"], role: "Watches CI", muted: true, now: "- Watch CI." },
      ] as const) {
        expect(
          yield* toolkit
            .handle("bot_update", { slug: "probe", ...narrow })
            .pipe(lastResult, client.provide, asCaller(userThreadId)),
        ).toMatchObject({ botId: probe.id });
      }
      expect(client.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot).toMatchObject({
        tools: ["Read"],
        mcpServerNames: ["github"],
        runtimeMode: "approval-required",
        role: "Watches CI",
        muted: true,
      });
    }),
  ),
);

it.effect("shows one card for a change that widens, narrows and replaces custom MCP servers", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const spook = (yield* bots.create({
        name: "Spook",
        modelSelection: botModel,
        runtimeMode: "auto",
        tools: ["Read", "Grep"],
      })).bot;
      const client = approving();
      yield* toolkit
        .handle("bot_update", {
          slug: "spook",
          tools: ["Read", "Bash"],
          runtimeMode: "approval-required",
          customMcpServers: { linear },
        })
        .pipe(lastResult, client.provide, asCaller(userThreadId));

      expect(client.asked).toEqual([
        [
          'Change what the Bot "Spook" (@spook) can use?',
          "Tools: Read, Grep → Read, Bash (adds Bash; removes Grep)",
          "Runtime mode: auto → approval-required",
          "Custom MCP servers:",
          "- linear (http): https://mcp.linear.app/mcp",
          "  headers: Authorization=••••",
        ].join("\n"),
      ]);
      expect((yield* bots.get({ botId: spook.id })).bot).toMatchObject({
        tools: ["Read", "Bash"],
        runtimeMode: "approval-required",
        customMcpServers: { linear },
      });
    }),
  ),
);

it.effect("refuses a Bot moving a Bot to another provider, and asks anyone else", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const probe = (yield* bots.create({ name: "Probe", modelSelection: botModel })).bot;
      const toCodex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

      const fromBot = approving();
      const refused = yield* toolkit
        .handle("bot_update", { slug: "probe", modelSelection: toCodex })
        .pipe(lastResult, fromBot.provide, asCaller(probe.threadId));
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect((refused as { readonly message: string }).message).toContain(
        "Provider changes are made by the user in the UI.",
      );
      expect(fromBot.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot.modelSelection).toEqual(botModel);

      const fromUser = askingClient(() => Effect.succeed("decline"));
      expect(
        yield* toolkit
          .handle("bot_update", { slug: "probe", modelSelection: toCodex })
          .pipe(lastResult, fromUser.provide, asCaller(userThreadId)),
      ).toMatchObject({ code: "capability_denied" });
      expect(fromUser.asked).toEqual([
        [
          'Change what the Bot "Probe" (@probe) can use?',
          "Provider: claude-haiku-4-5 (claudeAgent) → gpt-5 (codex)",
        ].join("\n"),
      ]);

      const client = approving();
      const sonnet = { ...botModel, model: "claude-sonnet-4-5" };
      yield* toolkit
        .handle("bot_update", { slug: "probe", modelSelection: sonnet })
        .pipe(lastResult, client.provide, asCaller(probe.threadId));
      expect(client.asked).toEqual([]);
      expect((yield* bots.get({ botId: probe.id })).bot.modelSelection).toEqual(sonnet);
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
