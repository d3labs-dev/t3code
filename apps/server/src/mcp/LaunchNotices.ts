import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestratorMcpFailure,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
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

/** A caller to tell once a run it started, by a launch or a send, here or in a linked environment, ends. */
export const LaunchNotice = Schema.Struct({
  callerThreadId: ThreadId,
  threadId: ThreadId,
  runId: RunId,
  /** Null for a thread here. */
  environmentId: Schema.NullOr(EnvironmentId),
  link: Schema.NullOr(Schema.String),
  // Notices stored before sends could ask for one were all launches.
  started: Schema.Literals(["launch", "send"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("launch" as const)),
  ),
});
export type LaunchNotice = typeof LaunchNotice.Type;

const decodeStoredNotice = Schema.decodeUnknownOption(Schema.fromJsonString(LaunchNotice));
const encodeStoredNotice = Schema.encodeSync(Schema.fromJsonString(LaunchNotice));

const noticeKey = (notice: LaunchNotice) =>
  `${notice.environmentId ?? "here"}:${notice.threadId}:${notice.runId}`;

/** Refusals that waiting again cannot change: the link is refused, or the thread or run there is gone. */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

/**
 * `notifyOnCompletion` on `t3_thread_launch` and `t3_thread_send`. A notice is stored until its caller is told, so a
 * restart resumes the wait; the notice's stable ids make one sent again a replay.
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
  yield* sql`
    CREATE TABLE IF NOT EXISTS pending_launch_notices (
      notice_key TEXT PRIMARY KEY,
      notice TEXT NOT NULL
    )
  `;

  const endedHere = Effect.fn("LaunchNotices.endedHere")(
    function* (notice: LaunchNotice) {
      const thread = yield* threads.getThreadShell(notice.threadId);
      if (thread === null) return undefined;
      const result = yield* threads
        .waitForThread({
          threadId: notice.threadId,
          runId: notice.runId,
          projectId: thread.projectId,
          timeoutMs: 24 * 60 * 60 * 1000,
          untilDelegatedWorkSettled: true,
        })
        .pipe(Effect.repeat({ while: (result) => result.timedOut }));
      const run = result.resultRun ?? result.run;
      return run == null ? undefined : runOutcome(run);
    },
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
      text: `The thread you ${notice.started === "send" ? "messaged" : "launched"}, ${notice.link ?? notice.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${notice.threadId}${where}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `${notice.started === "send" ? "Messaged" : "Launched"} thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  // A notice that fails to send stays stored, so the next start sends it again.
  const follow = Effect.fn("LaunchNotices.follow")(
    function* (notice: LaunchNotice) {
      const status =
        notice.environmentId === null
          ? yield* endedHere(notice)
          : yield* endedThere(notice, notice.environmentId);
      if (status !== undefined) yield* tell(notice, status);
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

  const start: LaunchNotices["Service"]["start"] = sql<{
    readonly notice: string;
  }>`SELECT notice FROM pending_launch_notices`.pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(
        rows.flatMap((row) => Option.toArray(decodeStoredNotice(row.notice))),
        follow,
        {
          discard: true,
        },
      ),
    ),
    Effect.ignoreCause({ log: true }),
  );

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

/** Watches `notice` where the server provides notices; a toolkit built without them skips it. */
export const watchIfProvided = (notice: LaunchNotice) =>
  Effect.serviceOption(LaunchNotices).pipe(
    Effect.flatMap((notices) =>
      Option.isSome(notices) ? notices.value.watch(notice) : Effect.void,
    ),
  );
