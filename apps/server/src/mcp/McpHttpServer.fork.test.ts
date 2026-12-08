import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, ProviderInstanceId, ThreadId, type BotRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";

import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../config.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotService from "../bots/BotService.ts";
import * as OrchestratorTools from "./toolkits/orchestrator/tools.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");

it.effect("offers ask_user only to a Bot's thread, and refuses it elsewhere", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const botThreadId = ThreadId.make("thread-bot");
      const scopeFor = (token: string, threadId: ThreadId) => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId,
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("claude"),
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
        issuedAt: 1,
      });
      const AskUserToolkit = Toolkit.make(OrchestratorTools.OrchestratorToolkit.tools.ask_user);
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          AskUserToolkit,
          McpToolAccess.toLayer(AskUserToolkit, {
            ask_user: McpToolAccess.actsAsCaller(() =>
              Effect.succeed({ status: "pending" as const }),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
        Layer.provide(
          Layer.mock(BotService.BotService)({
            getByThreadId: (threadId) =>
              Effect.succeed(
                threadId === botThreadId
                  ? Option.some({ tools: ["Read"] as ReadonlyArray<string> } as BotRecord)
                  : Option.none(),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === "regularToken"
                  ? scopeFor(presented, ThreadId.make("thread-regular"))
                  : presented === "botToken"
                    ? scopeFor(presented, botThreadId)
                    : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          return (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(
                Effect.flatMap((response) => response.json),
                Effect.map(
                  (body) =>
                    body as {
                      readonly result?: {
                        readonly tools?: ReadonlyArray<{ readonly name: string }>;
                      };
                      readonly error?: unknown;
                    },
                ),
              );
        });
      const call = {
        name: "ask_user",
        arguments: { title: "Ship it?", actions: [{ id: "ship", label: "Ship" }] },
      };

      const regular = yield* session("regularToken");
      expect((yield* regular("tools/list", {})).result?.tools?.map((tool) => tool.name)).toEqual(
        [],
      );
      expect(yield* regular("tools/call", call)).toHaveProperty("error");

      const bot = yield* session("botToken");
      expect((yield* bot("tools/list", {})).result?.tools?.map((tool) => tool.name)).toEqual([
        "ask_user",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "offers T3's thread tools to a Bot only with Coding threads on, and to every other thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const threadOf = (token: string) => ThreadId.make(`thread-${token}`);
        const toolsOfBot: Record<string, ReadonlyArray<string>> = {
          [threadOf("coder")]: ["Read", "Bash", "CodingThreads"],
          [threadOf("scout")]: ["Read", "Bash"],
        };
        const ThreadTools = Toolkit.make(
          ProjectToolkit.tools.t3_thread_launch,
          OrchestratorToolkit.tools.t3_thread_send,
          ThreadToolkit.tools.t3_thread_organize,
        );
        const settingsContext = yield* Layer.build(ServerSettings.layerTest());
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            ThreadTools,
            McpToolAccess.toLayer(ThreadTools, {
              t3_thread_launch: McpToolAccess.reads(() => Effect.die("not called")),
              t3_thread_send: McpToolAccess.reads(() => Effect.die("not called")),
              t3_thread_organize: McpToolAccess.reads(() =>
                Effect.succeed({ settlesWhenTurnEnds: true as const }),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
              Layer.mock(ProjectService.ProjectService)({}),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: process.cwd(),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(DocumentText.DocumentText)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(RemoteDelegation.RemoteDelegation)({}),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-http-server-test-" }),
              NodeCrypto.layer,
            ),
          ),
          Layer.provide(
            Layer.mock(BotService.BotService)({
              getByThreadId: (threadId) =>
                Effect.succeed(
                  Option.map(
                    Option.fromNullishOr(toolsOfBot[threadId]),
                    (tools) => ({ tools }) as BotRecord,
                  ),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed({
                  environmentId,
                  requestNamespace: token,
                  thread: {
                    threadId: threadOf(token),
                    providerSessionId: token,
                    providerInstanceId: ProviderInstanceId.make("claude"),
                  },
                  client: undefined,
                  capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
                  issuedAt: 1,
                }),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (token: string, method: string, params: object) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            return (yield* response.json) as {
              readonly result?: {
                readonly isError?: boolean;
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
              };
              readonly error?: unknown;
            };
          });
        const listed = (token: string) =>
          rpc(token, "tools/list", {}).pipe(
            Effect.map((body) => body.result?.tools?.map((tool) => tool.name).toSorted()),
          );
        const organize = { name: "t3_thread_organize", arguments: { action: "settle" } };
        const settled = { result: { structuredContent: { settlesWhenTurnEnds: true } } };
        const allThreadTools = ["t3_thread_launch", "t3_thread_organize", "t3_thread_send"];

        expect(yield* listed("scout")).toEqual([]);
        for (const name of allThreadTools) {
          expect(yield* rpc("scout", "tools/call", { name, arguments: {} })).toHaveProperty(
            "error",
          );
        }

        expect(yield* listed("coder")).toEqual(allThreadTools);
        expect(yield* rpc("coder", "tools/call", organize)).toMatchObject(settled);

        expect(yield* listed("regular")).toEqual(allThreadTools);
        expect(yield* rpc("regular", "tools/call", organize)).toMatchObject(settled);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
