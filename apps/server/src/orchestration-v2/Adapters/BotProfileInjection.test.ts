import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug, type BotHarnessProfile } from "@t3tools/contracts/bot";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { FakeCopilotRuntime, makeFakeCopilotAdapter } from "@t3tools/provider-copilot/testing";
import * as CursorAgentSdk from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { makeCursorAdapter, makeFinishingCursorAgent } from "@t3tools/provider-cursor/testing";
import { FxSettings } from "@t3tools/provider-fx/settings";
import { makeFxAdapter } from "@t3tools/provider-fx/testing";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { makeKiroAdapter } from "@t3tools/provider-kiro/testing";
import { makeFakeMuse, makeHarness, startConversation } from "@t3tools/provider-muse/testing";
import { asyncEventStream, makeOpenCodeRuntimeHarness } from "@t3tools/provider-opencode/testing";
import { makeFakePi, openRuntime } from "@t3tools/provider-pi/testing";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as CodexClient from "effect-codex-app-server/client";
import type * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { BUILT_IN_DRIVERS } from "../../provider/builtInDrivers.ts";
import { makeReplayServerConfig } from "../../../testkit/ProviderReplayHarness.ts";
import { makeTurnInput } from "./AcpAdapter.testkit.ts";
import { makeAntigravityAdapter } from "./AntigravityAdapter.ts";
import * as ClaudeAdapter from "./ClaudeAdapter.ts";
import { ServerConfig } from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexSampleUsage from "../../usage/CodexSampleUsage.ts";
import * as CodexAdapter from "./CodexAdapter.ts";
import { CODEX_DEFAULT_INSTANCE_ID } from "./CodexAdapterSupport.ts";
import {
  event,
  out,
  promptAccepted,
  resumed,
  SESSION,
  terminalOf,
  turnInput,
} from "./OpenCode2Adapter.testkit.ts";

const BOT_PROFILE: BotHarnessProfile = {
  botId: BotId.make("bot-scout"),
  slug: BotSlug.make("scout"),
  name: "Scout",
  systemPromptMode: "custom",
  staticInstructions: "You are Scout.",
  dynamicContext: "Roster: scout, builder.",
  additionalDirectories: [],
};
const BOT_INSTRUCTIONS = "You are Scout.\n\nRoster: scout, builder.";

const CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const FX_SETTINGS = Schema.decodeSync(FxSettings)({ enabled: true });
const KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });
const ACP_REGISTRY_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/fixture-agent",
});

const layerProbe = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
).pipe(Layer.provideMerge(NodeCrypto.layer));

/**
 * The Bot instructions an adapter sent a new thread before the model's first reply, without the
 * adapter's own instructions; `undefined` when it sent none.
 */
type BotInstructionsProbe = () => Effect.Effect<
  string | undefined,
  Cause.YieldableError,
  Layer.Success<typeof layerProbe> | Scope.Scope
>;

const PULL_REQUEST_LINKING_END = "</pull_request_linking>";

/** T3's own instructions end with its pull-request block, and a Bot's profile follows it. */
function afterT3Instructions(text: string): string | undefined {
  const end = text.lastIndexOf(PULL_REQUEST_LINKING_END);
  assert.isAtLeast(end, 0, `T3's instructions are missing from:\n${text}`);
  const rest = text.slice(end + PULL_REQUEST_LINKING_END.length);
  if (rest === "") return undefined;
  assert.isTrue(rest.startsWith("\n\n"), `Expected a blank line after T3's instructions:\n${rest}`);
  return rest.slice(2);
}

const runtimePolicy = (cwd: string, runtimeMode: RuntimeMode = "full-access") =>
  ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd,
  });

type Adapter = Pick<ProviderAdapter.ProviderAdapter["Service"], "openSession">;

const firstTurn = Effect.fnUntraced(function* <A>(input: {
  readonly adapter: Adapter;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly cwd: string;
  readonly runtimeMode?: RuntimeMode;
  readonly sent: Effect.Effect<A>;
}) {
  const threadId = ThreadId.make(`thread-bot-profile-${input.instanceId}`);
  const modelSelection = { instanceId: input.instanceId, model: input.model };
  const policy = runtimePolicy(input.cwd, input.runtimeMode);
  const runtime = yield* input.adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`provider-session-bot-profile-${input.instanceId}`),
    modelSelection,
    runtimePolicy: policy,
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  yield* runtime.startTurn(
    makeTurnInput({
      threadId,
      providerThread,
      instanceId: input.instanceId,
      runtimePolicy: policy,
      now: yield* DateTime.now,
      modelSelection,
      messageText: "Plan the week.",
    }),
  );
  return yield* input.sent;
});

const mockAcpAgentPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url));
});

const mockAcpAgentSpawn = (mockAgentPath: string, cwd?: string) => ({
  command: process.execPath,
  args: [mockAgentPath],
  ...(cwd === undefined ? {} : { cwd }),
  env: { T3_ACP_SESSION_LIFECYCLE: "1" },
});

const mockAcpRuntime = Effect.gen(function* () {
  const mockAgentPath = yield* mockAcpAgentPath;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return (runtimeInput: AcpAdapterRuntimeInput) =>
    Layer.build(
      AcpSessionRuntime.layer({
        ...runtimeInput,
        spawn: mockAcpAgentSpawn(mockAgentPath, runtimeInput.cwd),
        authMethodId: "test",
      }).pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner)),
      ),
    ).pipe(
      Effect.flatMap((context) =>
        Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context)),
      ),
    );
});

function promptText(payload: unknown): string {
  const blocks = Predicate.hasProperty(payload, "prompt") ? payload.prompt : [];
  return (Array.isArray(blocks) ? blocks : [])
    .flatMap((block: unknown) =>
      Predicate.hasProperty(block, "text") && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n\n");
}

/** The text blocks of the first prompt an ACP adapter sends: the request, T3's notes, the profile. */
const acpBotInstructions = <E, R>(
  instanceId: ProviderInstanceId,
  makeAdapter: (
    nativeLogging: () => Pick<AcpSessionRuntime.AcpSessionRuntimeOptions, "requestLogger">,
  ) => Effect.Effect<Adapter, E, R>,
  runtimeMode?: RuntimeMode,
) =>
  Effect.gen(function* () {
    const prompt = yield* Deferred.make<string>();
    const adapter = yield* makeAdapter(() => ({
      requestLogger: (request) =>
        request.method === "session/prompt" && request.status === "started"
          ? Deferred.succeed(prompt, promptText(request.payload)).pipe(Effect.asVoid)
          : Effect.void,
    }));
    const sent = yield* firstTurn({
      adapter,
      instanceId,
      model: "default",
      cwd: process.cwd(),
      ...(runtimeMode === undefined ? {} : { runtimeMode }),
      sent: Deferred.await(prompt),
    });
    return afterT3Instructions(sent);
  });

/** A Codex app-server that answers the handshake and `thread/start`, recording each start. */
const scriptedCodexAppServer = (onThreadStart: (params: unknown) => void) =>
  Effect.gen(function* () {
    const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done<void>>();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let pending = "";
    const results: Partial<Record<string, (params: unknown) => unknown>> = {
      initialize: () => ({
        userAgent: "T3 Code/0.0.0",
        codexHome: "/tmp/codex-home",
        platformFamily: "unix",
        platformOs: "linux",
      }),
      "config/read": () => ({ config: {}, origins: {} }),
      "thread/start": (params) => {
        onThreadStart(params);
        return codexThreadStarted("native-codex-bot-profile");
      },
    };
    const answer = (line: string) => {
      const frame: unknown = JSON.parse(line);
      if (!Predicate.hasProperty(frame, "id") || !Predicate.hasProperty(frame, "method")) return;
      const result = results[String(frame.method)];
      const reply =
        result === undefined
          ? { id: frame.id, error: { code: -32601, message: `Unscripted ${String(frame.method)}` } }
          : { id: frame.id, result: result(Reflect.get(frame, "params")) };
      Queue.offerUnsafe(inbound, encoder.encode(`${JSON.stringify(reply)}\n`));
    };
    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(inbound),
      stdout: () =>
        Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            const lines = (
              pending + (typeof chunk === "string" ? chunk : decoder.decode(chunk))
            ).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) if (line.trim() !== "") answer(line);
          }),
        ),
      stderr: () => Sink.drain,
    });
    return yield* CodexClient.make(stdio);
  });

const codexThreadStarted = (nativeThreadId: string) => ({
  thread: {
    id: nativeThreadId,
    sessionId: nativeThreadId,
    projectId: null,
    forkedFromId: null,
    preview: "",
    ephemeral: false,
    modelProvider: "openai",
    createdAt: 1782622440,
    updatedAt: 1782622440,
    status: { type: "idle" },
    path: `/tmp/${nativeThreadId}.jsonl`,
    cwd: "/workspace",
    cliVersion: "0.144.0",
    source: "vscode",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  },
  model: "gpt-5.4",
  modelProvider: "openai",
  serviceTier: null,
  cwd: "/workspace",
  instructionSources: [],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
  reasoningEffort: "medium",
});

/** OpenCode 1 puts the profile in each prompt's system text. */
const openCodeV1BotInstructions = Effect.gen(function* () {
  const systems: Array<string | undefined> = [];
  const harness = yield* makeOpenCodeRuntimeHarness("bot-profile", "root", {
    event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
    session: {
      create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
      get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
      messages: async () => ({ data: [] }),
      promptAsync: async (input: { system?: string }) => {
        systems.push(input.system);
        return { data: true };
      },
      abort: async () => ({ data: true }),
      children: async () => ({ data: [] }),
    },
  });
  yield* harness.startTurn();
  yield* harness.awaitLatestTurn();
  assert.lengthOf(systems, 1);
  return afterT3Instructions(systems[0] ?? "");
});

/** OpenCode 2 puts it in the session's instructions entry. */
const openCodeV2BotInstructions = Effect.gen(function* () {
  const instructions: Array<unknown> = [];
  const { runtime, thread } = yield* resumed(
    [
      out("session.prompt", { sessionID: SESSION, text: "<any>" }),
      promptAccepted,
      event("session.execution.succeeded", { sessionID: SESSION }),
    ],
    { external: true, onInstructions: (input) => instructions.push(input) },
  );
  const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
  yield* runtime.startTurn(turnInput(thread));
  yield* Fiber.join(terminal);
  assert.lengthOf(instructions, 1);
  const [entry] = instructions;
  return afterT3Instructions(Predicate.hasProperty(entry, "value") ? String(entry.value) : "");
});

const PROBES: Partial<Record<string, BotInstructionsProbe>> = {
  // Codex keeps a thread's developer instructions from `thread/start`.
  codex: () =>
    Effect.gen(function* () {
      const threadStarts: Array<unknown> = [];
      const serverConfig = yield* makeReplayServerConfig("codex-bot-profile").pipe(Effect.orDie);
      const adapter = yield* CodexAdapter.makeCodexAdapter({
        instanceId: CODEX_DEFAULT_INSTANCE_ID,
        settings: CODEX_SETTINGS,
        environment: {},
        clientFactory: {
          open: () => scriptedCodexAppServer((params) => threadStarts.push(params)),
        },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig,
        sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
          Effect.provideService(ServerConfig, serverConfig),
        ),
      }).pipe(Effect.provide(ServerSettings.layerTest()));
      const threadId = ThreadId.make("thread-codex-bot-profile");
      const modelSelection = {
        instanceId: CODEX_DEFAULT_INSTANCE_ID,
        model: "gpt-5.4",
      };
      const policy = runtimePolicy("/workspace");
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-codex-bot-profile"),
        modelSelection,
        runtimePolicy: policy,
      });
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy: policy });
      assert.lengthOf(threadStarts, 1);
      const [params] = threadStarts;
      return Predicate.hasProperty(params, "developerInstructions")
        ? String(params.developerInstructions)
        : undefined;
    }),

  // A Bot's custom system prompt replaces T3's preset.
  claudeAgent: () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const opened = yield* Deferred.make<ClaudeAdapter.ClaudeAgentSdkQueryOptions>();
      const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        settings: CLAUDE_SETTINGS,
        environment: {},
        attachmentsDir: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-profile-" }),
        fileSystem,
        path: yield* Path.Path,
        random: yield* SecureRandom.SecureRandom,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        queryRunner: {
          allocateSessionId: Effect.succeed("native-claude-bot-profile"),
          open: (input) =>
            Deferred.succeed(opened, input.options).pipe(
              Effect.as({
                messages: Stream.never,
                offer: () => Effect.void,
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                renameSession: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                mcpServerStatus: Effect.succeed([]),
                readMcpResource: () => Effect.die("unexpected MCP resource read"),
                callMcpTool: () => Effect.die("unexpected MCP tool call"),
                mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                listPermissionRules: Effect.die("unexpected permission rules read"),
                hasListeningServer: Effect.succeed(false),
                stopTask: () => Effect.void,
                interrupt: Effect.void,
                close: Effect.void,
              }),
            ),
          forkSession: () => Effect.die("unused"),
          subagentLaunchToolUseId: () => Effect.succeed(null),
          subagentModel: () => Effect.succeed(null),
          assertComplete: Effect.void,
        },
      });
      const { systemPrompt } = yield* firstTurn({
        adapter,
        instanceId: ClaudeAdapter.CLAUDE_DEFAULT_INSTANCE_ID,
        model: "claude-sonnet-4-6",
        cwd: "/workspace",
        sent: Deferred.await(opened),
      });
      if (!Predicate.isObject(systemPrompt)) {
        return assert.fail("Claude opened its query without a system prompt");
      }
      if (systemPrompt.type === "preset") return afterT3Instructions(systemPrompt.append ?? "");
      return [systemPrompt.prompt]
        .flat()
        .filter((section) => section !== SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
        .join("\n\n");
    }),

  // After T3's runtime notes in the first message.
  cursor: () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bot-profile-" });
      const agent = yield* makeFinishingCursorAgent;
      const instanceId = ProviderInstanceId.make("cursor");
      const adapter = yield* makeCursorAdapter({
        instanceId,
        environment: { HOME: workspace },
      }).pipe(
        Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, agent.runner),
        Effect.provide(TestProviderHost.layer({ cwd: workspace })),
      );
      return afterT3Instructions(
        yield* firstTurn({
          adapter,
          instanceId,
          model: "composer-2.5",
          cwd: workspace,
          sent: agent.nextMessage,
        }),
      );
    }),

  fx: () =>
    acpBotInstructions(
      ProviderInstanceId.make("fx-bot-profile"),
      (nativeLogging) =>
        Effect.gen(function* () {
          return yield* makeFxAdapter({
            instanceId: ProviderInstanceId.make("fx-bot-profile"),
            settings: FX_SETTINGS,
            environment: {},
            selfInvocation: yield* resolveSelfInvocation(),
            nativeLogging,
            makeRuntime: yield* mockAcpRuntime,
          });
        }),
      // fx offers Full access only where `fx status` lists it, and the mock agent does not.
      "auto",
    ),

  kiro: () =>
    acpBotInstructions(ProviderInstanceId.make("kiro-bot-profile"), (nativeLogging) =>
      Effect.gen(function* () {
        return yield* makeKiroAdapter({
          instanceId: ProviderInstanceId.make("kiro-bot-profile"),
          settings: KIRO_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          nativeLogging,
          makeRuntime: yield* mockAcpRuntime,
        });
      }),
    ),

  // The registry's own launch path, resolved to the mock agent.
  acpRegistry: () =>
    acpBotInstructions(ProviderInstanceId.make("acp-registry-bot-profile"), (nativeLogging) =>
      Effect.gen(function* () {
        const mockAgentPath = yield* mockAcpAgentPath;
        return yield* makeAcpRegistryAdapter({
          instanceId: ProviderInstanceId.make("acp-registry-bot-profile"),
          settings: ACP_REGISTRY_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          nativeLogging,
        }).pipe(
          Effect.provide(
            Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
              resolve: () =>
                Effect.succeed({
                  distribution: "local" as const,
                  spawn: mockAcpAgentSpawn(mockAgentPath),
                }),
            }),
          ),
        );
      }),
    ),

  // After T3's pull-request notes in the system prompt Antigravity's session appends.
  antigravity: () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const random = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* mockAcpAgentPath;
      const appended = yield* Deferred.make<string | undefined>();
      const instanceId = ProviderInstanceId.make("antigravity-bot-profile");
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          Deferred.succeed(appended, input.sessionSystemPromptAppend).pipe(
            Effect.andThen(
              makeAntigravityAcpRuntime({
                ...input,
                childProcessSpawner,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: input.cwd,
                  env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_AGENT_VERSION: "1.5.1" },
                },
              }),
            ),
            Effect.provideService(SecureRandom.SecureRandom, random),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const append = yield* firstTurn({
        adapter,
        instanceId,
        model: "gemini-test-low",
        cwd: process.cwd(),
        sent: Deferred.await(appended),
      });
      return afterT3Instructions(append ?? "");
    }),

  opencode: () =>
    Effect.all([openCodeV1BotInstructions, openCodeV2BotInstructions]).pipe(
      Effect.map(([v1, v2]) => {
        assert.strictEqual(v2, v1, "OpenCode 2 sent different Bot instructions from OpenCode 1");
        return v1;
      }),
    ),

  // After T3's notes in the system message its session appends.
  githubCopilot: () =>
    Effect.gen(function* () {
      const copilot = new FakeCopilotRuntime();
      const systemMessage = yield* firstTurn({
        adapter: yield* makeFakeCopilotAdapter(copilot),
        instanceId: ProviderInstanceId.make("copilot-test"),
        model: "auto",
        cwd: process.cwd(),
        sent: Effect.sync(() => copilot.session.options.systemMessage),
      });
      return afterT3Instructions(systemMessage?.content ?? "");
    }),

  // Its own input part between T3's runtime notes and the request.
  muse: () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeMuse();
      const harness = yield* makeHarness(fake);
      yield* startConversation(harness, fake);
      const input = fake.calls.find((call) => call.method === "turn/start")?.params.input;
      const parts = (Array.isArray(input) ? input : []).map((part: unknown) =>
        Predicate.hasProperty(part, "text") ? String(part.text) : "",
      );
      return afterT3Instructions(parts.slice(0, -1).join("\n\n"));
    }),

  // The launch hands it to the T3 extension, which adds it to Pi's system prompt.
  pi: () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-pi-bot-profile"),
        threadId: ThreadId.make("thread-pi-test"),
        providerSessionId: "mcp-session-pi-bot-profile",
        providerInstanceId: ProviderInstanceId.make("pi"),
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-pi-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake);
      const instructions = fake.lastSpawn().env.T3_PI_BOT_INSTRUCTIONS;
      return Redacted.isRedacted(instructions) ? Redacted.value(instructions) : instructions;
    }),
};

const resolverFor = (bot: boolean) => ({
  resolve: () => (bot ? Effect.succeedSome(BOT_PROFILE) : Effect.succeedNone),
  pendingUpdate: () => Effect.succeedNone,
});

describe("Bot profile injection", () => {
  it.effect.each(BUILT_IN_DRIVERS.map((driver) => driver.driverKind))(
    "gives the Bot profile to a Bot's thread and to no other thread: %s",
    (kind) =>
      Effect.gen(function* () {
        const probe = PROBES[kind];
        if (probe === undefined) {
          return assert.fail(
            `No Bot profile probe for ${kind}: give its adapter the Bot profile and add a probe here.`,
          );
        }
        const sent = (bot: boolean) =>
          probe().pipe(
            Effect.provideService(BotHarnessResolver.BotHarnessResolver, resolverFor(bot)),
            Effect.scoped,
          );
        assert.strictEqual(yield* sent(true), BOT_INSTRUCTIONS, `${kind}, a Bot's thread`);
        assert.notInclude((yield* sent(false)) ?? "", BOT_INSTRUCTIONS, `${kind}, another thread`);
      }).pipe(Effect.provide(layerProbe)),
  );
});
