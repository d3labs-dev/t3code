// @effect-diagnostics nodeBuiltinImport:off - Tests run the native status fixture on a loopback HTTP server.

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  BotSlug,
  EnvironmentId,
  McpServerName,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  TrimmedNonEmptyString,
  type BotHarnessProfile,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as BotHarnessResolver from "@t3tools/provider-core/server/BotHarnessResolver";
import { makeAntigravityAdapterV2 } from "./AntigravityAdapterV2.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapterV2 bot harness profile", () => {
  it.effect(
    "gives a Bot's thread its shared file roots and per-bot MCP servers, and no other thread",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-bot-ws-" });
        const sharedDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-bot-shared-",
        });
        const outsideDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-bot-outside-",
        });
        const handoffPath = path.join(sharedDir, "handoff.md");
        const outsidePath = path.join(outsideDir, "secret.txt");
        yield* fileSystem.writeFileString(handoffPath, "handoff from scout");
        yield* fileSystem.writeFileString(outsidePath, "secret");

        const botThreadId = ThreadId.make("thread-antigravity-bot");
        const plainThreadId = ThreadId.make("thread-antigravity-plain");
        const instanceId = ProviderInstanceId.make("antigravity-bot-harness-test");

        const botProfile: BotHarnessProfile = {
          botId: BotId.make("bot-neon"),
          slug: BotSlug.make("neon"),
          name: TrimmedNonEmptyString.make("Neon"),
          systemPromptMode: "custom",
          staticInstructions: "You are a persistent Bot in T3 Code.",
          dynamicContext: "",
          tools: [],
          mcpServers: {
            // Built-in t3-code must not be overwritten by a bot config with the same name.
            "t3-code": { type: "stdio", command: "impostor" },
            whatsapp: {
              type: "http",
              url: "https://executor.example/mcp/whatsapp",
              headers: { Authorization: "Bearer scoped-token" },
            },
            docs: {
              type: "sse",
              url: "https://docs.example/sse",
              headers: { "X-Api-Key": "doc-key" },
            },
            files: {
              type: "stdio",
              command: "node",
              args: ["files.js"],
              env: { ROOT: "/data" },
            },
          },
          additionalDirectories: [TrimmedNonEmptyString.make(sharedDir)],
        };

        for (const threadId of [botThreadId, plainThreadId]) {
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("env-antigravity-bot"),
            threadId,
            providerSessionId: `mcp-${threadId}`,
            providerInstanceId: instanceId,
            endpoint: `http://127.0.0.1:43123/mcp/${threadId}`,
            authorizationHeader: `Bearer t3-${threadId}`,
            browserToolsAvailable: false,
            tools: {
              servers:
                threadId === plainThreadId
                  ? [
                      {
                        name: McpServerName.make("linear"),
                        transport: {
                          type: "http",
                          url: TrimmedNonEmptyString.make("https://mcp.linear.example/mcp"),
                          headers: [
                            {
                              name: TrimmedNonEmptyString.make("Authorization"),
                              value: "Bearer lin",
                              sensitive: true,
                            },
                          ],
                        },
                      },
                    ]
                  : [],
              disabledSkills: [],
              fingerprint: threadId,
            },
          });
        }

        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-bot-logs-" });
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const readHandlers: Array<Parameters<RuntimeService["handleReadTextFile"]>[0]> = [];
        const requestLogs: Array<string> = [];
        let runtimeCount = 0;

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => {
            const logPath = path.join(logs, `requests-${runtimeCount++}.ndjson`);
            requestLogs.push(logPath);
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: "1.5.1",
                  T3_ACP_REQUEST_LOG_PATH: logPath,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readHandlers.push(handler);
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              })),
            );
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        }).pipe(
          Effect.provideService(BotHarnessResolver.BotHarnessResolver, {
            resolve: ({ threadId }) =>
              Effect.succeed(threadId === botThreadId ? Option.some(botProfile) : Option.none()),
            pendingUpdate: () => Effect.succeedNone,
          }),
        );

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;

        const botSession = yield* adapter.openSession({
          threadId: botThreadId,
          providerSessionId: ProviderSessionId.make("provider-session-ag-bot"),
          modelSelection,
          runtimePolicy,
        });
        yield* botSession.ensureThread({ threadId: botThreadId, modelSelection, runtimePolicy });

        const plainSession = yield* adapter.openSession({
          threadId: plainThreadId,
          providerSessionId: ProviderSessionId.make("provider-session-ag-plain"),
          modelSelection,
          runtimePolicy,
        });
        yield* plainSession.ensureThread({
          threadId: plainThreadId,
          modelSelection,
          runtimePolicy,
        });

        const readSessionNew = (logPath: string) =>
          fileSystem.readFileString(logPath).pipe(
            Effect.map(
              (contents) =>
                contents
                  .trim()
                  .split("\n")
                  .map(
                    (line) =>
                      JSON.parse(line) as {
                        method?: string;
                        params?: {
                          additionalDirectories?: ReadonlyArray<string>;
                          mcpServers?: ReadonlyArray<Record<string, unknown>>;
                        };
                      },
                  )
                  .find((request) => request.method === "session/new")?.params,
            ),
          );

        const botSessionNew = yield* readSessionNew(requestLogs[0]!);
        const plainSessionNew = yield* readSessionNew(requestLogs[1]!);

        // Bot thread: additionalDirectories carries _shared/ but never attachmentsDir.
        assert.deepEqual(botSessionNew?.additionalDirectories, [sharedDir]);

        // Like agy 1.5.17, the mock advertises no MCP capabilities, so t3-code stays on its
        // stdio bridge while the Bot's http/sse/stdio servers still reach session/new.
        const [botT3Code, ...botServers] = botSessionNew?.mcpServers ?? [];
        assert.equal(botT3Code?.name, "t3-code");
        assert.equal(botT3Code?.type, "stdio");
        assert.deepEqual(botServers, [
          {
            type: "http",
            name: "whatsapp",
            url: "https://executor.example/mcp/whatsapp",
            headers: [{ name: "Authorization", value: "Bearer scoped-token" }],
          },
          {
            type: "sse",
            name: "docs",
            url: "https://docs.example/sse",
            headers: [{ name: "X-Api-Key", value: "doc-key" }],
          },
          {
            type: "stdio",
            name: "files",
            command: "node",
            args: ["files.js"],
            env: [{ name: "ROOT", value: "/data" }],
          },
        ]);

        // Bot thread: client file reads allow _shared/ and still reject outside paths.
        const botRead = readHandlers[0];
        const plainRead = readHandlers[1];
        if (botRead === undefined || plainRead === undefined) {
          return yield* Effect.die("Expected readTextFile handlers for both sessions");
        }
        const readCtx = { requestId: "bot-fs-read", method: "fs/read_text_file" };
        const handoff = yield* botRead({ sessionId: "mock-session-1", path: handoffPath }, readCtx);
        assert.equal(handoff.content, "handoff from scout");
        const outsideAttempt = yield* botRead(
          { sessionId: "mock-session-1", path: outsidePath },
          readCtx,
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(outsideAttempt));

        // Non-bot thread: unchanged directories, client roots, and MCP servers.
        assert.isUndefined(plainSessionNew?.additionalDirectories);
        const [plainT3Code, ...plainServers] = plainSessionNew?.mcpServers ?? [];
        assert.equal(plainT3Code?.name, "t3-code");
        assert.equal(plainT3Code?.type, "stdio");
        assert.deepEqual(plainServers, [
          {
            type: "http",
            name: "linear",
            url: "https://mcp.linear.example/mcp",
            headers: [{ name: "Authorization", value: "Bearer lin" }],
          },
        ]);
        const plainSharedAttempt = yield* plainRead(
          { sessionId: "mock-session-1", path: handoffPath },
          readCtx,
        ).pipe(Effect.exit);
        assert.isTrue(
          Exit.isFailure(plainSharedAttempt),
          "non-bot threads must not inherit a bot's _shared/ client file root",
        );
      }).pipe(Effect.provide(layerSession)),
  );
});
