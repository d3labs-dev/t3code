import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { FollowRetrySchedule } from "../peer/RemoteDelegation.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { MAX_WAIT_TIMEOUT_MS } from "./threadAccess.ts";

/** A caller to tell once the first run of a thread it launched, here or in a linked environment, ends. */
export const LaunchNotice = Schema.Struct({
  callerThreadId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  projectId: ProjectId,
  /** Null for a thread launched here. */
  environmentId: Schema.NullOr(EnvironmentId),
  link: Schema.NullOr(Schema.String),
});
export type LaunchNotice = typeof LaunchNotice.Type;

const decodeStoredNotice = Schema.decodeUnknownOption(Schema.fromJsonString(LaunchNotice));
const encodeStoredNotice = Schema.encodeSync(Schema.fromJsonString(LaunchNotice));

const isApprovalKind = Schema.is(ProviderRequestKind);

const noticeKey = (notice: LaunchNotice) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.runId}`;

/** Refusals that waiting again cannot change: the link is refused, or the thread or run there is gone. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

/**
 * `t3_thread_launch`'s `notifyOnCompletion`. A notice is stored until its caller is told, so a
 * restart resumes the wait; the notice's stable ids make one sent again a replay. While it waits
 * here, the caller also hears each question and approval the launched thread raises.
 */
export class LaunchNotices extends Context.Service<
  LaunchNotices,
  {
    readonly watch: (notice: LaunchNotice) => Effect.Effect<void>;
    /** Resumes every notice a restart cut short, each wait started before it returns. */
    readonly start: Effect.Effect<void>;
  }
>()("t3/mcp/LaunchNotices") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  const retry = yield* FollowRetrySchedule;
  // Watches live as long as this service, so shutting down stops them.
  const watchers = yield* Scope.Scope;
  // A busy caller's thread lock delays only its own messages, which stay in event order.
  const callerReactions = yield* KeyedLock.makeRunner<ThreadId>();
  yield* sql`
    CREATE TABLE IF NOT EXISTS pending_launch_notices (
      notice_key TEXT PRIMARY KEY,
      notice TEXT NOT NULL
    )
  `;

  const endedHere = (notice: LaunchNotice) =>
    threads
      .waitForThread({
        threadId: notice.threadId,
        runId: notice.runId,
        projectId: notice.projectId,
        timeoutMs: 24 * 60 * 60 * 1000,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        Effect.repeat({ while: (result) => result.timedOut }),
        Effect.map((result) => {
          const run = result.resultRun ?? result.run;
          return run == null ? undefined : runOutcome(run);
        }),
        Effect.catchTags({
          ThreadManagementThreadNotFoundError: () => Effect.undefined,
          ThreadManagementRunNotFoundError: () => Effect.undefined,
          ThreadManagementThreadArchivedError: () => Effect.undefined,
        }),
        Effect.retry(retry),
      );

  // Removing a link makes every call through it an invalid request.
  const linkGone = (environmentId: EnvironmentId) =>
    Option.isNone(links)
      ? Effect.succeed(true)
      : links.value.get(environmentId).pipe(
          Effect.map(Option.isNone),
          Effect.orElseSucceed(() => false),
        );

  const endedThere = Effect.fn("LaunchNotices.endedThere")(function* (
    notice: LaunchNotice,
    environmentId: EnvironmentId,
  ) {
    const caller = yield* threads.getThreadShell(notice.callerThreadId);
    if (Option.isNone(forwarding) || caller === null) return undefined;
    const scope: McpInvocationContext.McpThreadInvocationScope = {
      environmentId: hereId,
      requestNamespace: `launch-notice:${caller.id}`,
      thread: {
        threadId: caller.id,
        providerSessionId: `launch-notice:${notice.threadId}`,
        providerInstanceId: caller.modelSelection.instanceId,
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
    };
    return yield* forwarding.value
      .waitForThread(scope, environmentId, {
        threadId: notice.threadId,
        runId: notice.runId,
        timeoutMs: MAX_WAIT_TIMEOUT_MS,
        untilDelegatedWorkSettled: true,
      })
      .pipe(
        Effect.repeat({
          while: (result) => result.timedOut,
          schedule: Schedule.spaced("1 second"),
        }),
        Effect.map((result) => result.resultRun?.status ?? result.status),
        Effect.catch((error) =>
          (isFinal(error)
            ? Effect.succeed(true)
            : error.code === "invalid_request"
              ? linkGone(environmentId)
              : Effect.succeed(false)
          ).pipe(Effect.flatMap((final) => (final ? Effect.undefined : Effect.fail(error)))),
        ),
        // The other machine asleep or a dropped route: keep waiting.
        Effect.retry(retry),
      );
  });

  const tell = Effect.fn("LaunchNotices.tell")(function* (notice: LaunchNotice, status: string) {
    const caller = yield* threads.getThreadShell(notice.callerThreadId);
    if (caller === null || caller.deletedAt !== null || caller.archivedAt !== null) return;
    const key = noticeKey(notice);
    const where = notice.environmentId === null ? "" : ` environmentId ${notice.environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: notice.callerThreadId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${notice.link ?? notice.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${notice.threadId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: notice.threadId },
        threads: [
          {
            threadId: notice.threadId,
            ...(notice.environmentId === null ? {} : { environmentId: notice.environmentId }),
          },
        ],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const requestKey = (notice: LaunchNotice, request: OrchestrationV2RuntimeRequest["id"]) =>
    `${notice.callerThreadId}:${notice.threadId}:${request}`;

  // As a delegated task's question reaches its parent: one queued message per request.
  const askCaller = Effect.fn("LaunchNotices.askCaller")(function* (
    notice: LaunchNotice,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const asked =
      request.kind === "user_input"
        ? "question"
        : isApprovalKind(request.kind)
          ? "approval"
          : undefined;
    if (asked === undefined) return;
    const caller = yield* threads.getThreadShell(notice.callerThreadId);
    if (caller === null || caller.deletedAt !== null || caller.archivedAt !== null) return;
    const key = requestKey(notice, request.id);
    const launched = `The thread you launched, ${notice.link ?? notice.threadId},`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice-request:${key}`),
      threadId: notice.callerThreadId,
      messageId: MessageId.make(`message:launch-notice-request:${key}`),
      text:
        asked === "question"
          ? `${launched} asked a question. Read it with t3_pending_request action read, threadId ${notice.threadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from your instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`
          : `${launched} is waiting for the user to approve a ${request.kind} request. Only the user can approve it; tell them if they need to act.`,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Launched thread has ${asked === "question" ? "a question" : "an approval"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // A request answered before its message ran takes the message back.
  const withdraw = Effect.fn("LaunchNotices.withdraw")(function* (
    notice: LaunchNotice,
    requestId: OrchestrationV2RuntimeRequest["id"],
  ) {
    const key = requestKey(notice, requestId);
    const messageId = MessageId.make(`message:launch-notice-request:${key}`);
    const { runs } = yield* threads.getThreadRecords(notice.callerThreadId, ["runs"]);
    const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
    if (queued === undefined) return;
    yield* threads.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`server:launch-notice-request-cancel:${key}`),
      threadId: notice.callerThreadId,
      runId: queued.id,
    });
  });

  const storedNotices = sql<{
    readonly notice: string;
  }>`SELECT notice FROM pending_launch_notices`.pipe(
    Effect.map((rows) => rows.flatMap((row) => Option.toArray(decodeStoredNotice(row.notice)))),
  );

  const onRequest = (request: OrchestrationV2RuntimeRequest, threadId: ThreadId) =>
    storedNotices.pipe(
      Effect.flatMap((notices) =>
        Effect.forEach(
          notices.filter((notice) => notice.environmentId === null && notice.threadId === threadId),
          (notice) =>
            callerReactions.run(
              notice.callerThreadId,
              (request.status === "pending"
                ? askCaller(notice, request)
                : withdraw(notice, request.id)
              ).pipe(Effect.ignoreCause({ log: true })),
            ),
          { discard: true },
        ),
      ),
      Effect.ignoreCause({ log: true }),
    );

  const withdrawAll = (notice: LaunchNotice) =>
    threads.getThreadRecords(notice.threadId, ["runtimeRequests"]).pipe(
      Effect.flatMap(({ runtimeRequests }) =>
        Effect.forEach(runtimeRequests, (request) => withdraw(notice, request.id), {
          discard: true,
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );

  // Requests already pending when a wait resumes; their stable ids make a repeat a replay.
  const askPendingHere = (notice: LaunchNotice) =>
    threads
      .getThreadRecords(notice.threadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      })
      .pipe(
        Effect.flatMap(({ runtimeRequests }) =>
          Effect.forEach(runtimeRequests, (request) => askCaller(notice, request), {
            discard: true,
          }),
        ),
        Effect.ignoreCause({ log: true }),
      );

  // A notice that fails to send stays stored, so the next start sends it again.
  const follow = Effect.fn("LaunchNotices.follow")(
    function* (notice: LaunchNotice) {
      if (notice.environmentId === null) yield* askPendingHere(notice);
      const status =
        notice.environmentId === null
          ? yield* endedHere(notice)
          : yield* endedThere(notice, notice.environmentId);
      if (status !== undefined) yield* tell(notice, status);
      // The end notice points the caller at the thread, so a request message still queued goes.
      if (notice.environmentId === null)
        yield* callerReactions.run(notice.callerThreadId, withdrawAll(notice));
      yield* sql`DELETE FROM pending_launch_notices WHERE notice_key = ${noticeKey(notice)}`;
    },
    (effect) =>
      effect.pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(watchers, { startImmediately: true }),
        Effect.asVoid,
      ),
  );

  const watch: LaunchNotices["Service"]["watch"] = (notice) =>
    sql`
      INSERT INTO pending_launch_notices (notice_key, notice)
      VALUES (${noticeKey(notice)}, ${encodeStoredNotice(notice)})
      ON CONFLICT (notice_key) DO NOTHING
    `.pipe(Effect.ignore({ log: true }), Effect.andThen(follow(notice)));

  const start: LaunchNotices["Service"]["start"] = Effect.gen(function* () {
    // Subscribed before the stored waits resume, so a request between the two is not missed.
    yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
      event.type === "runtime-request.updated"
        ? onRequest(event.payload, event.threadId)
        : Effect.void,
    ).pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(watchers, { startImmediately: true }));
    yield* storedNotices.pipe(
      Effect.flatMap((notices) => Effect.forEach(notices, follow, { discard: true })),
    );
  }).pipe(Effect.ignoreCause({ log: true }));

  return LaunchNotices.of({ watch, start });
});

/** On the SqlClient in context. */
export const layerOn = Layer.effect(LaunchNotices, make);

/** Its own database beside statev2.sqlite, so the orchestration schema and its migrations stay upstream's. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    return layerOn.pipe(
      Layer.provide(
        NodeSqliteClient.layer({
          filename: path.join(stateDir, "launch-notices.sqlite"),
          spanAttributes: { "db.name": "launch-notices.sqlite", "service.name": "t3code-server" },
        }),
      ),
    );
  }),
);
