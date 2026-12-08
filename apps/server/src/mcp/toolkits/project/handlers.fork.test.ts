import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as LinkedRunFollower from "../../../peer/LinkedRunFollower.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const threadCallerDependencies = (callerThreadId: ThreadId) => {
  const callerThread = McpToolAccessTestkit.liveThreadShell(callerThreadId);
  return Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]),
      refreshWorkspaceSnapshot: () => Effect.succeed([]),
    }),
    ServerSettings.layerTest({ fallbackModelSelection: null }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread: {
        threadId: callerThread.id,
        providerSessionId: "provider-session-caller",
        providerInstanceId: callerThread.modelSelection.instanceId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed(threadId === callerThread.id ? callerThread : null),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
    Layer.mock(Project.ProjectService)({}),
    McpToolAccessTestkit.layerNoBots,
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
};

it.effect("a thread's launch in a linked environment is supervised as its own launch here", () =>
  Effect.gen(function* () {
    const mac = EnvironmentId.make("environment:mac");
    const forwarded: Array<
      Parameters<LinkedRunFollower.LinkedRunFollower["Service"]["forwarded"]>
    > = [];
    const linked = Layer.mergeAll(
      threadCallerDependencies(ThreadId.make("thread:bot")),
      Layer.mock(PeerForwarding.PeerForwarding)({
        call: () =>
          Effect.succeed({
            threadId: ThreadId.make("thread:on-mac"),
            projectId: ProjectId.make("project:on-mac"),
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-haiku",
            },
            runId: RunId.make("run:on-mac"),
            status: "running",
          } as never),
      }),
      Layer.mock(LinkedRunFollower.LinkedRunFollower)({
        forwarded: (...args) => Effect.sync(() => void forwarded.push(args)),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(linked)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { environmentId: mac, title: "Fix login", message: "Fix it" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(linked));

    expect(
      forwarded.map(([environmentId, { threadId, runId }]) => [environmentId, threadId, runId]),
    ).toEqual([[mac, ThreadId.make("thread:on-mac"), RunId.make("run:on-mac")]]);
  }),
);
