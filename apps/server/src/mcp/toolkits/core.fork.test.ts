import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "../../peer/handoff/ThreadHandoff.testkit.ts";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as BotService from "../../bots/BotService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./workflow/handlers.ts";
import { WorkflowToolkit } from "./workflow/tools.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const layerOrchestratorToolkitWithoutBots = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const layerThreadToolkitWithoutBots = McpHttpServer.layerThreadToolkit.pipe(
  Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
  Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
  Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
  // Tool analytics read the registry whenever one is present.
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
);

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

function scheduledTask(id: string, runtimeMode: "auto" | "full-access"): never {
  return {
    id,
    title: id,
    prompt: "Check the build",
    enabled: true,
    projectId: "project-a",
    threadId: null,
    schedule: { type: "interval", everyMs: 3_600_000 },
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode,
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    nextRunAt: null,
    lastRunStatus: "never",
    lastRunAt: null,
    lastRunThreadId: null,
    lastRunError: null,
    runCount: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  } as never;
}

it.effect("a Bot's thread changes provider only through bot_update", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const switches: Array<string> = [];
    const configure = (args: Record<string, unknown>) =>
      server.callTool({ name: "t3_thread_configure", arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: { ...scope.thread!, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          ThreadManagement.ThreadManagementService.of({
            getThreadShell: (id: ThreadId) =>
              Effect.succeed({
                id,
                projectId: "project",
                providerInstanceId: "claudeAgent",
                activeRunId: "run",
                archivedAt: null,
                runtimeMode: "full-access",
                interactionMode: "default",
                deletedAt: null,
              } as never),
            getProjectThreadRecords: ({ threadId: id }: { readonly threadId: ThreadId }) =>
              Effect.succeed({
                thread: {
                  id,
                  projectId: "project",
                  providerInstanceId: "claudeAgent",
                  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  deletedAt: null,
                },
              } as never),
            dispatch: (command: { readonly type: string }) =>
              Effect.sync(() => {
                switches.push(command.type);
                return { sequence: 7 } as never;
              }),
          } as never),
        ),
      );

    const toCodex = yield* configure({ modelSelection: { instanceId: "codex", model: "gpt-5" } });
    expect(declaredFailure(toCodex)).toMatchObject({ code: "capability_denied" });
    expect(declaredFailure(toCodex).message).toContain(
      "Provider changes are made by the user in the UI.",
    );

    const otherBot = yield* configure({
      threadId: "other-bot-thread",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    });
    expect(declaredFailure(otherBot)).toMatchObject({ code: "capability_denied" });
    expect(declaredFailure(otherBot).message).toContain("bot_update");
    expect(switches).toEqual([]);

    const ownModel = yield* configure({
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
    });
    expect(ownModel.isError).toBe(false);

    const plainThread = yield* configure({
      threadId: "plain-thread",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
    });
    expect(plainThread.isError).toBe(false);
    expect(switches).toEqual(["thread.model-selection.set", "provider.switch"]);
  }).pipe(
    Effect.provide(
      layerThreadToolkitWithoutBots.pipe(
        Layer.provide(
          Layer.mock(BotService.BotService)({
            getByThreadId: (id) =>
              Effect.succeed(
                ["mcp-core-thread", "other-bot-thread"].includes(id)
                  ? Option.some({ slug: "spook", threadId: id } as never)
                  : Option.none(),
              ),
          }),
        ),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
      ),
    ),
  ),
);

/** Every toolkit with a tool that starts work; Bot "spook" holds two threads, one without Bash. */
const layerBotStartingWork = (forward: PeerForwarding.PeerForwarding["Service"]["call"]) =>
  Layer.mergeAll(
    layerOrchestratorToolkitWithoutBots,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(
      Layer.mock(BotService.BotService)({
        getByThreadId: (id) =>
          Effect.succeed(
            id === "plain-thread"
              ? Option.none()
              : Option.some({
                  slug: "spook",
                  tools: id === "bot-with-bash" ? ["Read", "Bash"] : ["Read"],
                } as never),
          ),
      }),
    ),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        ServerSettings.layerTest(),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () =>
            Effect.succeed({
              tasks: [
                {
                  ...(scheduledTask("task-here", "auto") as object),
                  threadId: "bot-without-bash",
                },
                scheduledTask("task-elsewhere", "auto"),
              ],
            } as never),
        }),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(PeerForwarding.PeerForwarding)({ call: forward }),
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.mock(PeerLinks.PeerLinks)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        HandoffTestkit.layerUnused,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadImportService.ThreadImportService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-bot-starts-" }),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect(
  "a Bot without Bash starts threads and tasks only in its own thread, never a link's",
  () =>
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const ran = "ran";
      const outcome = (caller: string, name: string, args: object) =>
        server.callTool({ name, arguments: args as Record<string, unknown> }).pipe(
          Effect.map((result) => declaredFailure(result)?.message ?? ran),
          Effect.catchCause(() => Effect.succeed(ran)),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            thread: { ...scope.thread!, threadId: ThreadId.make(caller) },
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const schedule = { type: "once", runAt: "2027-01-01T00:00:00Z" };
      // [tool, arguments, where its work runs, whether it can go to a linked environment]
      const entryPoints = [
        ["delegate_task", { task: "Run ls", mode: "async" }, "elsewhere", false],
        ["create_threads", { threads: [{ title: "Child", prompt: "Run ls" }] }, "elsewhere", false],
        ["t3_thread_launch", { title: "Child", message: "Run ls" }, "elsewhere", true],
        ["t3_thread_transfer", { action: "fork" }, "elsewhere", true],
        [
          "schedule_task",
          { prompt: "Run ls", schedule, bindToCurrentThread: false },
          "elsewhere",
          true,
        ],
        ["schedule_task", { scheduledTaskId: "task-elsewhere", enabled: true }, "elsewhere", true],
        ["run_scheduled_task_now", { taskId: "task-elsewhere" }, "elsewhere", true],
        [
          "schedule_task",
          { scheduledTaskId: "task-here", bindToCurrentThread: false },
          "elsewhere",
          true,
        ],
        ["schedule_task", { prompt: "Reply", schedule }, "own thread", true],
        ["schedule_task", { scheduledTaskId: "task-here", enabled: true }, "own thread", true],
        ["run_scheduled_task_now", { taskId: "task-here" }, "own thread", true],
        [
          "t3_thread_transfer",
          { action: "merge_back", targetThreadId: "plain-thread" },
          "none",
          true,
        ],
      ] as const;
      const refusal = "The Bot @spook has no Bash, so it can't start threads or tasks.";

      for (const [name, args, runs, linkable] of entryPoints) {
        const label = `${name} ${JSON.stringify(args)}`;
        expect(yield* outcome("bot-without-bash", name, args), label).toBe(
          runs === "elsewhere" ? refusal : ran,
        );
        for (const caller of ["bot-with-bash", "plain-thread"]) {
          expect(yield* outcome(caller, name, args), `${caller} ${label}`).not.toBe(refusal);
        }
        if (!linkable) continue;
        const linked = { ...args, environmentId: "linked-env" };
        forwardedCalls.length = 0;
        expect(yield* outcome("bot-without-bash", name, linked), `linked ${label}`).toBe(
          runs === "none" ? ran : refusal,
        );
        expect(forwardedCalls, `linked ${label}`).toEqual(runs === "none" ? [name] : []);
        for (const caller of ["bot-with-bash", "plain-thread"]) {
          forwardedCalls.length = 0;
          yield* outcome(caller, name, linked);
          expect(forwardedCalls, `${caller} linked ${label}`).toEqual([name]);
        }
      }
    }).pipe(
      Effect.provide(
        layerBotStartingWork((_scope, tool) =>
          Effect.sync(() => {
            forwardedCalls.push(tool.name);
            return {} as never;
          }),
        ),
      ),
    ),
);
const forwardedCalls: Array<string> = [];

it.effect("a Bot cannot start a workflow, because no thread can call t3_workflow", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const error = yield* server
      .callTool({
        name: "t3_workflow",
        arguments: { action: "start", workflow: "shell", idempotencyKey: "k" },
      })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(error.message).toContain("Tool 't3_workflow' not found");
  }).pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(Workflows.Workflows)({})),
      ),
    ),
  ),
);
