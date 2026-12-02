import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  BotSlug,
  BotTaskId,
  EnvironmentId,
  MessageId,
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
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-tools-" });
    const sent: Array<ThreadManagement.ThreadManagementSendInput> = [];
    const launched: Array<string> = [];
    const botsRoot = (yield* Path.Path).join(baseDir, "bots");
    const folders = fileSystem.readDirectory(botsRoot).pipe(
      Effect.map((entries) => entries.filter((entry) => entry !== "_shared")),
      Effect.orElseSucceed(() => []),
    );
    let backingProjectId: ProjectId | null = null;
    const threadModes = new Map<ThreadId, BotThreadModes>();
    const setThreadModes = (threadId: ThreadId, change: Partial<BotThreadModes>) => {
      const modes = threadModes.get(threadId);
      if (modes !== undefined) threadModes.set(threadId, { ...modes, ...change });
    };
    const dependencies = BotService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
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
            dispatch: (command) =>
              Effect.sync(() => {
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

it.effect("creates a Bot on the calling thread's model, lists it, and updates it by slug", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const created = yield* toolkit
        .handle("bot_create", { name: "Scout", soul: "I cite primary sources." })
        .pipe(lastResult, approving().provide, asCaller(userThreadId));
      const scout = Option.getOrThrow(yield* bots.getBySlug(BotSlug.make("scout")));
      expect(created).toMatchObject({ botId: scout.id, threadId: "thread:bot:Scout" });
      expect(scout.modelSelection).toEqual(liveThreadShell(userThreadId).modelSelection);
      expect((yield* bots.get({ botId: scout.id })).documents.soul).toBe("I cite primary sources.");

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
            heartbeat: "- Watch CI.",
          })
          .pipe(lastResult, asCaller(userThreadId)),
      ).toMatchObject({ botId: scout.id, slug: "scout" });
      const updated = yield* bots.get({ botId: scout.id });
      expect(updated.bot).toMatchObject({ role: "Checks sources", muted: true });
      expect(updated.documents).toMatchObject({
        soul: "I cite primary sources.",
        heartbeat: "- Watch CI.",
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
        brief: "Ship the release plan.",
        status: "open",
        result: null,
        carrierRunId: RunId.make("run:coding"),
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

it.effect("lets a primary Bot's check-in scout read Bots but not change them", () =>
  withBotTools(({ toolkit, bots, store }) =>
    Effect.gen(function* () {
      const kelsier = (yield* bots.create({ name: "Kelsier", modelSelection: botModel })).bot;
      const scoutThreadId = ThreadId.make("thread:bot-scout:kelsier");
      yield* store.setHeartbeatThreadId({ botId: kelsier.id, threadId: scoutThreadId });

      expect(
        yield* toolkit.handle("bot_list", {}).pipe(lastResult, asCaller(scoutThreadId)),
      ).toEqual({ bots: [expect.objectContaining({ slug: "kelsier" })] });
      for (const denied of [
        toolkit.handle("bot_update", { slug: "kelsier", muted: true }),
        toolkit.handle("bot_create", { name: "Vin" }),
      ]) {
        expect(yield* denied.pipe(lastResult, asCaller(scoutThreadId))).toEqual(
          expect.objectContaining({
            code: "capability_denied",
            message: "Background check-in scouts have read-only access to T3 Code.",
          }),
        );
      }
      expect((yield* bots.get({ botId: kelsier.id })).bot.muted).toBe(false);
      expect((yield* bots.list({})).bots).toHaveLength(1);
    }),
  ),
);

it.effect("asks the user to approve the design, and makes nothing until they do", () =>
  withBotTools(({ toolkit, bots, launched, folders }) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const decided = yield* Deferred.make<ApprovalAction>();
      const client = askingClient(() =>
        Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(decided))),
      );
      const creating = yield* toolkit
        .handle("bot_create", {
          name: "Scout",
          role: "Checks sources",
          tools: ["Read", "WebSearch"],
          soul: "I cite primary sources.",
        })
        .pipe(lastResult, client.provide, asCaller(userThreadId), Effect.forkChild);
      yield* Deferred.await(reached);

      expect(client.asked).toEqual([
        [
          'Create the Bot "Scout"?',
          "Role: Checks sources",
          "Model: gpt-5 (codex)",
          "Runtime mode: full-access",
          "Tools: Read, WebSearch",
          "MCP servers: none",
          "SOUL: I cite primary sources.",
        ].join("\n"),
      ]);
      expect((yield* bots.list({})).bots).toEqual([]);
      expect(launched).toEqual([]);
      expect(yield* folders).toEqual([]);

      yield* Deferred.succeed(decided, "accept");
      const created = yield* Fiber.join(creating);
      const scout = Option.getOrThrow(yield* bots.getBySlug(BotSlug.make("scout")));
      expect(created).toMatchObject({ botId: scout.id });
      expect(scout).toMatchObject({ role: "Checks sources", tools: ["Read", "WebSearch"] });
      expect(yield* folders).toEqual([scout.id]);
    }),
  ),
);

it.effect("makes nothing when the user declines, the request expires, or no one can be asked", () =>
  withBotTools(({ toolkit, bots, launched, folders }) =>
    Effect.gen(function* () {
      const refusals = [
        askingClient(() => Effect.succeed("decline")).provide,
        askingClient(() => Effect.succeed("cancel")).provide,
        askingClient(() => Effect.fail("request timed out")).provide,
        // A client without elicitation cannot show the user anything.
        <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
      ];
      for (const provide of refusals) {
        expect(
          yield* toolkit
            .handle("bot_create", { name: "Scout" })
            .pipe(lastResult, provide, asCaller(userThreadId)),
        ).toMatchObject({ code: "capability_denied" });
      }
      expect((yield* bots.list({ includeArchived: true })).bots).toEqual([]);
      expect(launched).toEqual([]);
      expect(yield* folders).toEqual([]);
    }),
  ),
);

it.effect("refuses a Bot broader than the calling Bot, and caps omitted grants at its own", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const lead = (yield* bots.create({
        name: "Lead",
        modelSelection: botModel,
        tools: ["Read", "Grep"],
        mcpServerNames: ["github"],
      })).bot;
      const client = approving();
      const create = (input: Parameters<typeof toolkit.handle<"bot_create">>[1]) =>
        toolkit
          .handle("bot_create", input)
          .pipe(lastResult, client.provide, asCaller(lead.threadId));

      for (const [input, outside] of [
        [{ name: "Wide", tools: ["Read", "Bash"] }, "Bash"],
        [{ name: "Wide", mcpServerNames: ["github", "linear"] }, "linear"],
      ] as const) {
        expect(yield* create(input)).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining(outside),
        });
      }
      expect(client.asked).toEqual([]);
      expect(Option.isNone(yield* bots.getBySlug(BotSlug.make("wide")))).toBe(true);

      yield* create({ name: "Narrow", mcpServerNames: ["github"] });
      expect(client.asked[0]).toContain("Tools: Read, Grep\nMCP servers: github\n");
      expect(Option.getOrThrow(yield* bots.getBySlug(BotSlug.make("narrow")))).toMatchObject({
        tools: ["Read", "Grep"],
        mcpServerNames: ["github"],
      });
    }),
  ),
);

it.effect(`refuses a thread's Bot past ${BotService.BOT_CREATIONS_PER_THREAD} without asking`, () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const client = approving();
      const create = (name: string, caller: ThreadId) =>
        toolkit.handle("bot_create", { name }).pipe(lastResult, client.provide, asCaller(caller));
      for (let index = 0; index < BotService.BOT_CREATIONS_PER_THREAD; index++) {
        expect(yield* create(`Bot ${index}`, userThreadId)).toHaveProperty("botId");
      }

      expect(yield* create("One too many", userThreadId)).toMatchObject({
        code: "invalid_request",
      });
      expect(client.asked).toHaveLength(BotService.BOT_CREATIONS_PER_THREAD);
      expect((yield* bots.list({})).bots).toHaveLength(BotService.BOT_CREATIONS_PER_THREAD);
      expect(yield* create("Elsewhere", ThreadId.make("thread:other"))).toHaveProperty("botId");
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
        { tools: ["Read"], role: "Watches CI", muted: true, heartbeat: "- Watch CI." },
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

it.effect("refuses a Bot making a Bot on another provider, and lets anyone else", () =>
  withBotTools(({ toolkit, bots }) =>
    Effect.gen(function* () {
      const spook = (yield* bots.create({ name: "Spook", modelSelection: botModel })).bot;
      const toCodex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };

      const fromBot = approving();
      const refused = yield* toolkit
        .handle("bot_create", { name: "Shell", modelSelection: toCodex })
        .pipe(lastResult, fromBot.provide, asCaller(spook.threadId));
      expect(refused).toMatchObject({ code: "capability_denied" });
      expect((refused as { readonly message: string }).message).toContain(
        "Provider changes are made by the user in the UI.",
      );
      expect(fromBot.asked).toEqual([]);
      expect((yield* bots.list({})).bots.map((entry) => entry.bot.slug)).toEqual(["spook"]);

      const sameProvider = approving();
      yield* toolkit
        .handle("bot_create", { name: "Helper", modelSelection: botModel })
        .pipe(lastResult, sameProvider.provide, asCaller(spook.threadId));
      const fromUser = approving();
      yield* toolkit
        .handle("bot_create", { name: "Coder", modelSelection: toCodex })
        .pipe(lastResult, fromUser.provide, asCaller(userThreadId));
      expect(
        (yield* bots.list({})).bots.map(({ bot }) => [bot.slug, bot.modelSelection.instanceId]),
      ).toEqual(
        expect.arrayContaining([
          ["helper", "claudeAgent"],
          ["coder", "codex"],
        ]),
      );
    }),
  ),
);
