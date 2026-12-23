import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { BotId, BotSlug, type BotRecord, type BotTask, BotTaskId } from "@t3tools/contracts/bot";
import type {
  OrchestrationV2AwaitedBotTask,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerPushDeviceRegistration } from "@t3tools/contracts/serverPush";
import { describe, expect, it } from "@effect/vitest";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as BotService from "../bots/BotService.ts";
import * as BotStore from "../bots/BotStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerPush from "./ServerPush.ts";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");

const phone: ServerPushDeviceRegistration = {
  deviceId: "phone-1",
  userId: "server-push",
  expoPushToken: "ExponentPushToken[phone-1]",
  preferences: {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  },
};

type ExpoTicket =
  | { readonly status: "ok"; readonly id: string }
  | {
      readonly status: "error";
      readonly message: string;
      readonly details: { readonly error: string };
    };

const decodeExpoMessages = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        to: Schema.String,
        priority: Schema.String,
        data: Schema.Record(Schema.String, Schema.String),
      }),
    ),
  ),
);
type ExpoMessage = ReturnType<typeof decodeExpoMessages>[number];
const decodeSavedDevices = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ServerPushDeviceRegistration)),
);

function threadShell(
  threadId: ThreadId,
  at: DateTime.Utc,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: threadId,
    projectId,
    title: `Task ${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRequests: [],
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const completed = (at: DateTime.Utc): Partial<OrchestrationV2ThreadShell> => ({
  status: "completed",
  latestRunCompletedAt: at,
});

function bot(threadId: ThreadId, overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: BotId.make(`bot-${threadId}`),
    slug: BotSlug.make("kelsier"),
    name: "Kelsier",
    role: "Chief of Staff",
    groupName: null,
    icon: "sparkles",
    color: "amber",
    isPrimary: true,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    systemPromptMode: "preset",
    muted: false,
    threadId,
    folderPath: "/bots/kelsier",
    archivedAt: null,
    createdAt: "2026-09-29T00:00:00.000Z",
    updatedAt: "2026-09-29T00:00:00.000Z",
    ...overrides,
  };
}

function assistantReply(
  threadId: ThreadId,
  runId: RunId,
  text: string,
  at: DateTime.Utc,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(`reply-${runId}`),
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text,
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: at,
    updatedAt: at,
  };
}

/** A Bot's finished turn, with the background work a shell read derives from its thread. */
function botTurnShell(
  threadId: ThreadId,
  runId: RunId,
  at: DateTime.Utc,
  awaitedBotTasks: ReadonlyArray<OrchestrationV2AwaitedBotTask>,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return threadShell(threadId, at, {
    ...completed(at),
    latestRunId: runId,
    pendingBackgroundTasks: derivePendingBackgroundWork({
      latestRun: { id: runId, ordinal: 0, status: "completed" },
      providerThreads: [],
      turnItems: [],
      hasActiveRun: false,
      awaitedBotTasks,
    }),
    ...overrides,
  });
}

const launchedFix: OrchestrationV2AwaitedBotTask = {
  taskId: BotTaskId.make("task-1"),
  description: "Fix the login redirect.",
};

function botTask(threadId: ThreadId, id: BotTaskId, createdAt: DateTime.Utc): BotTask {
  return {
    kind: "thread",
    id,
    requesterBotId: BotId.make(`bot-${threadId}`),
    targetThreadId: ThreadId.make(`job-${id}`),
    watchedEnvironmentId: null,
    brief: "Do the job.",
    status: "open",
    result: null,
    createdAt: DateTime.formatIso(createdAt),
    closedAt: null,
  };
}

/** A pending question's turn item, which ServerPush reads for the alert's text. */
function questionItem(
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  question: string,
  at: DateTime.Utc,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`item-${requestId}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "waiting",
    title: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
    type: "user_input_request",
    requestId,
    questions: [{ id: "q", header: "Export", question, options: [] }],
  };
}

/** The alert each push raised, in order; a card update alone raises none. */
const alertBodies = (requests: ReadonlyArray<ReadonlyArray<ExpoMessage>>) =>
  requests.flat().flatMap(({ data }) => (data.alert_id === undefined ? [] : [data.alert_body]));

function threadEvent(threadId: ThreadId): OrchestrationV2DomainEvent {
  return { type: "run.updated", threadId } as unknown as OrchestrationV2DomainEvent;
}

/** A server with fake thread and project services and a fake Expo push endpoint. */
const makeHarness = Effect.fn("makeHarness")(function* (baseDir: string) {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const threadReads = yield* Queue.unbounded<ThreadId>();
  const threads = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const bots = new Map<ThreadId, BotRecord>();
  const botLists = yield* Queue.unbounded<ReadonlyArray<BotRecord>>();
  const messages = new Map<ThreadId, ReadonlyArray<OrchestrationV2ConversationMessage>>();
  const turnItems = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
  const tasks = new Map<BotTaskId, BotTask>();
  const requests: Array<ReadonlyArray<ExpoMessage>> = [];
  const urls = new Set<string>();
  let nextTicket: ExpoTicket = { status: "ok", id: "ticket" };
  const project = {
    id: projectId,
    title: "T3 Code",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-29T00:00:00.000Z",
    updatedAt: "2026-09-29T00:00:00.000Z",
    deletedAt: null,
  } satisfies Project;

  const expo = HttpClient.make((request) =>
    Effect.sync(() => {
      urls.add(request.url);
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const messages = decodeExpoMessages(new TextDecoder().decode(body));
      requests.push(messages);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ data: messages.map(() => nextTicket) }),
      );
    }),
  );

  const layer = ServerPush.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused descriptor"),
        }),
        Layer.mock(ThreadManagementService)({
          streamDomainEvents: Stream.fromQueue(events),
          getThreadShell: (threadId) =>
            Queue.offer(threadReads, threadId).pipe(Effect.as(threads.get(threadId) ?? null)),
          // ServerPush reads only messages and turn items.
          getThreadRecords: (threadId) =>
            Effect.succeed({
              messages: messages.get(threadId) ?? [],
              turnItems: turnItems.get(threadId) ?? [],
            } as never),
          getShellSnapshot: () =>
            Effect.sync(() => ({
              schemaVersion: 2,
              snapshotSequence: 1,
              threads: [...threads.values()],
              archivedThreads: [],
            })),
        }),
        Layer.mock(ProjectService)({
          getById: () => Effect.succeedSome(project),
          snapshot: Effect.succeed({ projects: [project] } as never),
        }),
        Layer.mock(BotStore.BotStore)({
          findByThreadId: (threadId) => Effect.succeed(Option.fromUndefinedOr(bots.get(threadId))),
          getTask: (taskId) => Effect.succeed(Option.fromUndefinedOr(tasks.get(taskId))),
        }),
        Layer.mock(BotService.BotService)({
          subscribeList: () =>
            Stream.fromQueue(botLists).pipe(
              Stream.map((list) => ({
                bots: list.map((bot) => ({ bot, status: "idle" as const, since: 0 })),
                backingProjectId: null,
                codingThreads: [],
                groups: [],
              })),
            ),
        }),
        Layer.succeed(HttpClient.HttpClient, expo),
        ServerConfig.layerTest(process.cwd(), baseDir),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  /** Publishes a thread change and waits until the server has handled it. */
  const publish = Effect.fn("publish")(function* (thread: OrchestrationV2ThreadShell) {
    threads.set(thread.id, thread);
    yield* Queue.offer(events, threadEvent(thread.id));
    yield* Queue.take(threadReads);
    yield* ServerPush.ServerPush.pipe(Effect.flatMap((serverPush) => serverPush.drain));
  });

  /** Saves Bots the way BotService does, which announces the new list. */
  const saveBots = (...saved: ReadonlyArray<BotRecord>) =>
    Effect.gen(function* () {
      for (const bot of saved) bots.set(bot.threadId, bot);
      yield* Queue.offer(botLists, [...bots.values()]);
    });

  return {
    layer,
    requests,
    urls,
    threads,
    bots,
    saveBots,
    messages,
    turnItems,
    tasks,
    publish,
    threadReads,
    rejectNextPushes: (error: string) => {
      nextTicket = { status: "error", message: error, details: { error } };
    },
  };
});

const tempBaseDir = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "server-push-test-" })),
  Effect.provide(NodeServices.layer),
);

const readSavedDevices = (baseDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const contents = yield* fs.readFileString(
      path.join(config.stateDir, "server-push-devices.json"),
    );
    return yield* decodeSavedDevices(contents);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), baseDir).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );

describe("ServerPush", { concurrent: false }, () => {
  it.effect("pushes the card and alerts to a phone, and drops it once Expo says it is gone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-1");

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;
          expect(harness.requests).toEqual([]);
          expect(yield* readSavedDevices(baseDir)).toEqual([phone]);

          yield* harness.publish(threadShell(threadId, now));
          expect([...harness.urls]).toEqual([ServerPush.EXPO_PUSH_URL]);
          const [running] = harness.requests[0]!;
          expect(running).toMatchObject({ to: phone.expoPushToken, priority: "high" });
          expect(running!.data).toMatchObject({
            t3_kind: "agent_activity",
            device_id: phone.deviceId,
            user_id: phone.userId,
            active: "true",
            activity_title: "1 active agent",
          });
          expect(running!.data.alert_id).toBeUndefined();

          yield* harness.publish(
            threadShell(threadId, now, {
              pendingRequests: [
                {
                  id: RuntimeRequestId.make("request-1"),
                  kind: "dynamic_tool_call",
                  createdAt: now,
                  blocking: true,
                },
              ],
            }),
          );
          const [approval] = harness.requests[1]!;
          expect(approval!.data).toMatchObject({
            alert_title: "Task thread-1",
            alert_body: "Approval: T3 Code",
            alert_path: `/threads/${environmentId}/${threadId}`,
          });
          expect(approval!.data.alert_id).toMatch(/^[0-9a-f]{64}$/);

          harness.rejectNextPushes("DeviceNotRegistered");
          yield* harness.publish(threadShell(threadId, now));
          expect(harness.requests).toHaveLength(3);
          expect(yield* readSavedDevices(baseDir)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect(
    "stays quiet about work finished before startup and confirms a thread's first completion",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = yield* tempBaseDir;
          const harness = yield* makeHarness(baseDir);
          const now = yield* DateTime.now;
          // Recent enough to alert, had this process done the work.
          const beforeStartup = DateTime.add(now, { minutes: -1 });
          const justNow = DateTime.add(now, { seconds: 1 });

          yield* Effect.gen(function* () {
            const serverPush = yield* ServerPush.ServerPush;
            yield* serverPush.registerDevice(phone);
            yield* serverPush.drain;

            yield* harness.publish(
              threadShell(ThreadId.make("thread-old"), beforeStartup, completed(beforeStartup)),
            );
            expect(harness.requests).toEqual([]);

            const finished = threadShell(ThreadId.make("thread-new"), justNow, completed(justNow));
            yield* harness.publish(finished);
            expect(harness.requests).toEqual([]);

            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(harness.threadReads);
            yield* serverPush.drain;
            expect(harness.requests).toHaveLength(1);
            const [done] = harness.requests[0]!;
            expect(done!.data).toMatchObject({
              alert_title: "Task thread-new",
              alert_body: "Done: T3 Code",
              active: "false",
            });
          }).pipe(Effect.provide(harness.layer));
        }),
      ),
  );

  it.effect("names Bot alerts after the Bot, shows replies, skips NO_REPLY and its subagents", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const justNow = DateTime.add(now, { seconds: 1 });
        const replying = ThreadId.make("bot-replying");
        const silent = ThreadId.make("bot-silent");
        const toolOnly = ThreadId.make("bot-tool-only");
        const runId = RunId.make("run-1");
        harness.bots.set(replying, bot(replying));
        harness.bots.set(silent, bot(silent, { id: BotId.make("bot-silent"), name: "Vin" }));
        harness.bots.set(
          toolOnly,
          bot(toolOnly, { id: BotId.make("bot-tool-only"), name: "Sazed" }),
        );
        harness.messages.set(replying, [
          assistantReply(
            replying,
            runId,
            `## Update\nShipped the **[release notes](https://example.com/notes)** for \`v2\`.\n\n${"More detail. ".repeat(20)}`,
            justNow,
          ),
        ]);
        harness.messages.set(silent, [assistantReply(silent, runId, "NO_REPLY", justNow)]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(replying, now));
          yield* harness.publish(
            threadShell(replying, justNow, { ...completed(justNow), latestRunId: runId }),
          );
          const [done] = harness.requests[1]!;
          expect(done!.data).toMatchObject({
            alert_title: "Kelsier",
            activity_line_0: "Done\tKelsier\tChief of Staff",
          });
          expect(done!.data.alert_body).toBe("Shipped the release notes for v2.");

          for (const quiet of [silent, toolOnly]) {
            yield* harness.publish(threadShell(quiet, now));
            const shown = harness.requests.length;
            yield* harness.publish(
              threadShell(quiet, justNow, { ...completed(justNow), latestRunId: runId }),
            );
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(harness.threadReads);
            yield* serverPush.drain;
            expect(harness.requests).toHaveLength(shown + 1);
            expect(harness.requests[shown]![0]!.data.alert_id).toBeUndefined();
          }

          const subagent = ThreadId.make("bot-subagent");
          const lineage = {
            rootThreadId: replying,
            parentThreadId: replying,
            relationshipToParent: "subagent" as const,
          };
          const shown = harness.requests.length;
          yield* harness.publish(threadShell(subagent, now, { lineage }));
          yield* harness.publish(
            threadShell(subagent, justNow, { ...completed(justNow), latestRunId: runId, lineage }),
          );
          expect(harness.requests).toHaveLength(shown);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect(
    "says what a thread asks, alerts again for its next question, and sums up its reply",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = yield* tempBaseDir;
          const harness = yield* makeHarness(baseDir);
          const now = yield* DateTime.now;
          const later = DateTime.add(now, { seconds: 1 });
          const done = DateTime.add(now, { seconds: 2 });
          const threadId = ThreadId.make("thread-asks");
          const runId = RunId.make("run-1");
          const first = RuntimeRequestId.make("request-1");
          const second = RuntimeRequestId.make("request-2");
          const asking = (id: RuntimeRequestId, at: DateTime.Utc) =>
            threadShell(threadId, at, {
              pendingRequests: [{ id, kind: "user_input", createdAt: at, blocking: true }],
            });
          harness.turnItems.set(threadId, [
            questionItem(threadId, first, "Keep legacy CSV export or drop it?", now),
            questionItem(threadId, second, "Ship it to staging first?", later),
          ]);
          harness.messages.set(threadId, [
            assistantReply(
              threadId,
              runId,
              "## Summary\n\n- Ported **14** lead queries\n- All `12` tests pass\n\n```ts\nconst x = 1;\n```",
              done,
            ),
          ]);

          yield* Effect.gen(function* () {
            const serverPush = yield* ServerPush.ServerPush;
            yield* serverPush.registerDevice(phone);
            yield* serverPush.drain;

            yield* harness.publish(threadShell(threadId, now));
            yield* harness.publish(asking(first, now));
            yield* harness.publish(asking(second, later));
            yield* harness.publish(
              threadShell(threadId, done, { ...completed(done), latestRunId: runId }),
            );
            expect(alertBodies(harness.requests)).toEqual([
              "T3 Code · Keep legacy CSV export or drop it?",
              "T3 Code · Ship it to staging first?",
              "T3 Code · Ported 14 lead queries; All 12 tests pass",
            ]);
          }).pipe(Effect.provide(harness.layer));
        }),
      ),
  );

  it.effect("never shows a muted Bot, and clears its card once it is muted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("bot-thread");
        harness.bots.set(threadId, bot(threadId, { muted: true }));

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(threadId, now));
          expect(harness.requests).toEqual([]);

          harness.bots.set(threadId, bot(threadId));
          yield* harness.publish(threadShell(threadId, now));
          expect(harness.requests).toHaveLength(1);

          harness.bots.set(threadId, bot(threadId, { muted: true }));
          yield* harness.publish(
            threadShell(threadId, now, {
              pendingRequests: [
                {
                  id: RuntimeRequestId.make("request-1"),
                  kind: "dynamic_tool_call",
                  createdAt: now,
                  blocking: true,
                },
              ],
            }),
          );
          yield* TestClock.adjust("5 seconds");
          yield* Queue.take(harness.threadReads);
          yield* serverPush.drain;
          expect(harness.requests).toHaveLength(2);
          const [cleared] = harness.requests[1]!;
          expect(cleared!.data).toMatchObject({ active: "false", activity_expires_at: "0" });
          expect(cleared!.data.alert_id).toBeUndefined();
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("clears a Bot's card as soon as it is muted, with no thread change", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("bot-thread");

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;
          yield* harness.saveBots(bot(threadId));

          yield* harness.publish(threadShell(threadId, now));
          expect(harness.requests).toHaveLength(1);

          yield* harness.saveBots(bot(threadId, { muted: true }));
          yield* Queue.take(harness.threadReads);
          yield* serverPush.drain;
          yield* TestClock.adjust("5 seconds");
          yield* Queue.take(harness.threadReads);
          yield* serverPush.drain;
          expect(harness.requests).toHaveLength(2);
          const [cleared] = harness.requests[1]!;
          expect(cleared!.data).toMatchObject({ active: "false", activity_expires_at: "0" });
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("keeps pushing to phones registered before a restart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const now = yield* DateTime.now;

        const firstRun = yield* makeHarness(baseDir);
        yield* ServerPush.ServerPush.pipe(
          Effect.flatMap((serverPush) =>
            serverPush.registerDevice(phone).pipe(Effect.andThen(serverPush.drain)),
          ),
          Effect.provide(firstRun.layer),
        );

        const secondRun = yield* makeHarness(baseDir);
        yield* secondRun
          .publish(threadShell(ThreadId.make("thread-1"), now))
          .pipe(Effect.provide(secondRun.layer));
        expect(secondRun.requests[0]?.[0]?.to).toBe(phone.expoPushToken);
      }),
    ),
  );

  it.effect(
    "a Bot's coding threads alert only when they need the user; the Bot reports the rest",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = yield* tempBaseDir;
          const harness = yield* makeHarness(baseDir);
          const now = yield* DateTime.now;
          const justNow = DateTime.add(now, { seconds: 1 });
          const runId = RunId.make("run-1");
          const botThread = ThreadId.make("bot-thread");
          harness.bots.set(botThread, bot(botThread));
          harness.messages.set(botThread, [
            assistantReply(botThread, runId, "Shipped it.", justNow),
          ]);
          const launchedHere = ThreadId.make("launched-here");
          const launchedFromLink = ThreadId.make("launched-from-link");
          const byBot = (environment: EnvironmentId): Partial<OrchestrationV2ThreadShell> => ({
            createdBy: "agent",
            creationSource: "mcp",
            delegatedFrom: { environmentId: environment, threadId: botThread, title: "Kelsier" },
          });
          const runs: ReadonlyArray<readonly [ThreadId, Partial<OrchestrationV2ThreadShell>]> = [
            [ThreadId.make("user-thread"), {}],
            [
              launchedHere,
              {
                ...byBot(environmentId),
                lineage: {
                  rootThreadId: launchedHere,
                  parentThreadId: botThread,
                  relationshipToParent: null,
                },
              },
            ],
            [
              launchedFromLink,
              {
                ...byBot(EnvironmentId.make("env-omarchy")),
                linkOrigin: { sessionId: "session-1", label: "omarchy", access: "full-access" },
              },
            ],
            [botThread, { latestRunId: runId }],
          ];
          const approval = (at: DateTime.Utc): Partial<OrchestrationV2ThreadShell> => ({
            pendingRequests: [
              {
                id: RuntimeRequestId.make(`request-${DateTime.toEpochMillis(at)}`),
                kind: "dynamic_tool_call",
                createdAt: at,
                blocking: true,
              },
            ],
          });

          yield* Effect.gen(function* () {
            const serverPush = yield* ServerPush.ServerPush;
            yield* serverPush.registerDevice(phone);
            yield* serverPush.drain;

            for (const [threadId, overrides] of runs) {
              yield* harness.publish(threadShell(threadId, now, overrides));
              if (threadId !== botThread && threadId !== runs[0]![0]) {
                yield* harness.publish(
                  threadShell(threadId, now, { ...overrides, ...approval(now) }),
                );
                yield* harness.publish(threadShell(threadId, now, overrides));
              }
              yield* harness.publish(
                threadShell(threadId, justNow, { ...overrides, ...completed(justNow) }),
              );
            }
            const alerts = harness.requests
              .flat()
              .filter((message) => message.data.alert_id !== undefined)
              .map((message) => [message.data.alert_title, message.data.alert_body]);
            expect(alerts).toEqual([
              ["Task user-thread", "Done: T3 Code"],
              ["Task launched-here", "Approval: T3 Code"],
              ["Task launched-from-link", "Approval: T3 Code"],
              ["Kelsier", "Shipped it."],
            ]);
          }).pipe(Effect.provide(harness.layer));
        }),
      ),
  );

  it.effect(
    "names a Bot on its alerts, and its portrait when it has one, so the phone can show a chat",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = yield* tempBaseDir;
          const harness = yield* makeHarness(baseDir);
          const now = yield* DateTime.now;
          const justNow = DateTime.add(now, { seconds: 1 });
          const runId = RunId.make("run-1");
          const portrait = `avatar:${"a".repeat(64)}.webp`;
          const withPortrait = ThreadId.make("bot-portrait");
          const withShape = ThreadId.make("bot-shape");
          const plain = ThreadId.make("plain-thread");
          harness.bots.set(
            withPortrait,
            bot(withPortrait, { id: BotId.make("kelsier"), icon: portrait }),
          );
          harness.bots.set(
            withShape,
            bot(withShape, { id: BotId.make("bot-shape"), name: "Vin", icon: "squircle" }),
          );
          for (const threadId of [withPortrait, withShape]) {
            harness.messages.set(threadId, [
              assistantReply(threadId, runId, "Shipped it.", justNow),
            ]);
          }

          yield* Effect.gen(function* () {
            const serverPush = yield* ServerPush.ServerPush;
            yield* serverPush.registerDevice(phone);
            yield* serverPush.drain;

            for (const threadId of [withPortrait, withShape, plain]) {
              yield* harness.publish(threadShell(threadId, now));
              yield* harness.publish(
                threadShell(threadId, justNow, { ...completed(justNow), latestRunId: runId }),
              );
            }
            const alerts = harness.requests
              .flat()
              .filter((message) => message.data.alert_id !== undefined)
              .map((message) => [
                message.data.alert_title,
                message.data.alert_avatar,
                message.data.alert_bot,
              ]);
            expect(alerts).toEqual([
              ["Kelsier", portrait, "kelsier"],
              ["Vin", undefined, "bot-shape"],
              ["Task plain-thread", undefined, undefined],
            ]);
          }).pipe(Effect.provide(harness.layer));
        }),
      ),
  );

  it.effect("does not announce a Bot's turn as done while it waits on a task it launched", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const justNow = DateTime.add(now, { seconds: 1 });
        const threadId = ThreadId.make("bot-thread");
        const runId = RunId.make("run-1");
        harness.bots.set(threadId, bot(threadId));
        harness.messages.set(threadId, [
          assistantReply(threadId, runId, "Launched the fix. I'll tell you when it's done.", now),
        ]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(threadId, now));
          yield* harness.publish(botTurnShell(threadId, runId, justNow, [launchedFix]));
          yield* TestClock.adjust("5 seconds");
          yield* serverPush.drain;
          expect(alertBodies(harness.requests)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("announces only the Bot's report once the task it waited on closes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { minutes: 5 });
        const threadId = ThreadId.make("bot-thread");
        const launchRunId = RunId.make("run-1");
        const reportRunId = RunId.make("run-2");
        harness.bots.set(threadId, bot(threadId));
        const launched = assistantReply(
          threadId,
          launchRunId,
          "Launched the fix. I'll tell you when it's done.",
          now,
        );
        harness.messages.set(threadId, [launched]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(threadId, now));
          yield* harness.publish(botTurnShell(threadId, launchRunId, now, [launchedFix]));
          // The task closes once its wake run exists, so the wake run is what the shell shows.
          yield* harness.publish(threadShell(threadId, later, { latestRunId: reportRunId }));
          harness.messages.set(threadId, [
            launched,
            assistantReply(threadId, reportRunId, "The login fix is merged.", later),
          ]);
          yield* harness.publish(botTurnShell(threadId, reportRunId, later, []));
          expect(alertBodies(harness.requests)).toEqual(["The login fix is merged."]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("still asks the user through a Bot's push while it waits on a task", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("bot-thread");
        const runId = RunId.make("run-1");
        harness.bots.set(threadId, bot(threadId));
        harness.messages.set(threadId, [
          assistantReply(threadId, runId, "Launched the fix. I'll tell you when it's done.", now),
        ]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(threadId, now));
          yield* harness.publish(botTurnShell(threadId, runId, now, [launchedFix]));
          yield* harness.publish(
            botTurnShell(threadId, runId, now, [launchedFix], {
              pendingRequests: [
                {
                  id: RuntimeRequestId.make("request-1"),
                  kind: "user_input",
                  createdAt: now,
                  blocking: true,
                },
              ],
            }),
          );
          expect(alertBodies(harness.requests)).toEqual(["Input: Chief of Staff"]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("announces a Bot's turn that leaves only a dev server running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("bot-thread");
        const runId = RunId.make("run-1");
        harness.bots.set(threadId, bot(threadId));
        harness.messages.set(threadId, [
          assistantReply(threadId, runId, "The preview runs on port 3000.", now),
        ]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(threadShell(threadId, now));
          yield* harness.publish(
            botTurnShell(threadId, runId, now, [], {
              pendingBackgroundTasks: [{ taskId: "dev-server", kind: "command" }],
            }),
          );
          expect(alertBodies(harness.requests)).toEqual(["The preview runs on port 3000."]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect.each<{
    readonly turn: string;
    readonly reply: string;
    readonly wake?: string;
    readonly startsJob?: true;
    readonly muted?: true;
    readonly alerts: ReadonlyArray<string>;
  }>([
    { turn: "answers the user", reply: "It is blue.", alerts: ["It is blue."] },
    {
      turn: "reports another job",
      wake: "bot-task-update:task-2:done",
      reply: "The notes are ready.",
      alerts: ["The notes are ready."],
    },
    {
      turn: "reports a job and starts the next",
      wake: "bot-wake:task-2:run-9",
      reply: "The notes are ready. Now I'm sending them.",
      startsJob: true,
      alerts: ["The notes are ready. Now I'm sending them."],
    },
    {
      turn: "continues after a helper reported",
      wake: "bot-task-update:task-2:followed",
      reply: "I started the next part.",
      startsJob: true,
      alerts: [],
    },
    { turn: "starts a job", reply: "I started it.", startsJob: true, alerts: [] },
    { turn: "says nothing", reply: "NO_REPLY", alerts: [] },
    { turn: "is muted", reply: "It is blue.", muted: true, alerts: [] },
  ])(
    "a Bot's turn that $turn while an older job is open alerts at most once",
    ({ reply, wake, startsJob, muted, alerts }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseDir = yield* tempBaseDir;
          const harness = yield* makeHarness(baseDir);
          const now = yield* DateTime.now;
          const started = DateTime.add(now, { seconds: 1 });
          const done = DateTime.add(now, { seconds: 2 });
          const threadId = ThreadId.make("bot-thread");
          const runId = RunId.make("run-2");
          const nextJob = { taskId: BotTaskId.make("task-3"), description: "Send the notes." };
          harness.bots.set(threadId, bot(threadId, { muted: muted === true }));
          harness.tasks.set(launchedFix.taskId, botTask(threadId, launchedFix.taskId, now));
          harness.tasks.set(nextJob.taskId, botTask(threadId, nextJob.taskId, done));
          harness.messages.set(threadId, [
            {
              ...assistantReply(threadId, runId, "", started),
              id: MessageId.make(wake ?? "message-2"),
              role: "user",
              createdBy: wake === undefined ? "user" : "agent",
            },
            assistantReply(threadId, runId, reply, done),
          ]);
          const turn = { latestRunId: runId, latestRunStartedAt: started };

          yield* Effect.gen(function* () {
            const serverPush = yield* ServerPush.ServerPush;
            yield* serverPush.registerDevice(phone);
            yield* serverPush.drain;

            yield* harness.publish(threadShell(threadId, started, turn));
            const open = startsJob ? [launchedFix, nextJob] : [launchedFix];
            yield* harness.publish(botTurnShell(threadId, runId, done, open, turn));
            expect(alertBodies(harness.requests)).toEqual(alerts);
            if (alerts.length === 0) return;
            // The card still shows the Bot working, as the thread list does.
            expect(harness.requests.at(-1)![0]!.data.activity_line_0).toMatch(/^Working\t/);

            // The older job ends without another turn, such as when the user cancels it.
            const later = DateTime.add(done, { seconds: 1 });
            yield* harness.publish(botTurnShell(threadId, runId, later, [], turn));
            expect(harness.requests.at(-1)![0]!.data.activity_line_0).toMatch(/^Done\t/);
            expect(alertBodies(harness.requests)).toEqual(alerts);
          }).pipe(Effect.provide(harness.layer));
        }),
      ),
  );

  it.effect("does not repeat a Bot's answer after a restart, once its older job ends", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const beforeRestart = DateTime.add(now, { seconds: -10 });
        const threadId = ThreadId.make("bot-thread");
        const runId = RunId.make("run-2");
        harness.bots.set(threadId, bot(threadId));
        harness.messages.set(threadId, [
          assistantReply(threadId, runId, "It is blue.", beforeRestart),
        ]);

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          yield* harness.publish(botTurnShell(threadId, runId, beforeRestart, [launchedFix]));
          yield* harness.publish(botTurnShell(threadId, runId, beforeRestart, []));
          expect(harness.requests).toHaveLength(2);
          expect(alertBodies(harness.requests)).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  const cardA = RuntimeRequestId.make("card-a");
  const chat = ThreadId.make("bot-thread");
  const chatGroup = JSON.stringify([environmentId, chat]);
  const asking = (at: DateTime.Utc, ...ids: ReadonlyArray<RuntimeRequestId>) =>
    threadShell(chat, at, {
      pendingRequests: ids.map((id) => ({ id, kind: "card", createdAt: at, blocking: false })),
    });
  /** What each push does to the chat's alert on the phone, in order. */
  const alertChanges = (requests: ReadonlyArray<ReadonlyArray<ExpoMessage>>) =>
    requests
      .flat()
      .flatMap(({ data }) => [
        ...(data.alert_clear === undefined ? [] : [`clear ${data.alert_clear}`]),
        ...(data.alert_id === undefined ? [] : [data.alert_body]),
      ]);

  it.effect.each<{
    readonly how: string;
    readonly preferences?: Partial<ServerPushDeviceRegistration["preferences"]>;
    readonly turnEnds?: true;
    readonly reply?: string;
    readonly changes: ReadonlyArray<string>;
  }>([
    { how: "is answered", changes: ["Input: Chief of Staff", `clear ${chatGroup}`] },
    {
      how: "is answered with the ongoing card off",
      preferences: { liveActivitiesEnabled: false },
      changes: ["Input: Chief of Staff", `clear ${chatGroup}`],
    },
    {
      how: "is answered and the turn ends without a reply",
      turnEnds: true,
      changes: ["Input: Chief of Staff", `clear ${chatGroup}`],
    },
    {
      how: "is answered and the turn ends with NO_REPLY",
      turnEnds: true,
      reply: "NO_REPLY",
      changes: ["Input: Chief of Staff", `clear ${chatGroup}`],
    },
    {
      how: "is answered and the turn ends with a reply",
      turnEnds: true,
      reply: "Shipped it.",
      changes: ["Input: Chief of Staff", `clear ${chatGroup}`, "Shipped it."],
    },
    {
      how: "is answered but never alerted",
      preferences: { notifyOnInput: false },
      changes: [],
    },
  ])("clears a card's alert once the card $how", ({ preferences, turnEnds, reply, changes }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { seconds: 1 });
        const runId = RunId.make("run-1");
        harness.bots.set(chat, bot(chat));
        if (reply !== undefined) {
          harness.messages.set(chat, [assistantReply(chat, runId, reply, later)]);
        }

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice({
            ...phone,
            preferences: { ...phone.preferences, ...preferences },
          });
          yield* serverPush.drain;

          yield* harness.publish(asking(now, cardA));
          yield* harness.publish(
            threadShell(chat, later, {
              latestRunId: runId,
              ...(turnEnds ? completed(later) : {}),
            }),
          );
          if (turnEnds && reply !== "Shipped it.") {
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(harness.threadReads);
            yield* serverPush.drain;
          }
          expect(alertChanges(harness.requests)).toEqual(changes);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("keeps a chat's alert until its last open card is answered", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const harness = yield* makeHarness(baseDir);
        const now = yield* DateTime.now;
        const later = DateTime.add(now, { seconds: 1 });
        const cardB = RuntimeRequestId.make("card-b");
        const cardC = RuntimeRequestId.make("card-c");

        yield* Effect.gen(function* () {
          const serverPush = yield* ServerPush.ServerPush;
          yield* serverPush.registerDevice(phone);
          yield* serverPush.drain;

          // The alert speaks for the newest open card, so answering an older one changes nothing.
          yield* harness.publish(asking(now, cardA, cardB, cardC));
          yield* harness.publish(asking(later, cardB, cardC));
          expect(alertChanges(harness.requests)).toEqual(["Input: T3 Code"]);

          yield* harness.publish(asking(later, cardB));
          yield* harness.publish(threadShell(chat, later));
          expect(alertChanges(harness.requests)).toEqual([
            "Input: T3 Code",
            "Input: T3 Code",
            `clear ${chatGroup}`,
          ]);
        }).pipe(Effect.provide(harness.layer));
      }),
    ),
  );

  it.effect("clears the alert of a card that was already open when the server restarted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const baseDir = yield* tempBaseDir;
        const now = yield* DateTime.now;
        const firstRun = yield* makeHarness(baseDir);
        yield* ServerPush.ServerPush.pipe(
          Effect.flatMap((serverPush) =>
            serverPush.registerDevice(phone).pipe(Effect.andThen(serverPush.drain)),
          ),
          Effect.provide(firstRun.layer),
        );

        const secondRun = yield* makeHarness(baseDir);
        secondRun.threads.set(chat, asking(now, cardA));
        yield* Effect.gen(function* () {
          yield* Queue.take(secondRun.threadReads);
          yield* secondRun.publish(threadShell(chat, now));
          expect(alertChanges(secondRun.requests)).toEqual([
            "Input: T3 Code",
            `clear ${chatGroup}`,
          ]);
        }).pipe(Effect.provide(secondRun.layer));
      }),
    ),
  );
});
