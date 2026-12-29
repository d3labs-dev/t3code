import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { LaunchNotice } from "./LaunchNotices.ts";

const isApprovalKind = Schema.is(ProviderRequestKind);

/**
 * While `wait` waits for a thread launched here, its caller also hears each question and approval
 * that thread raises, as a delegated task's question reaches its parent. Stable ids make a request
 * sent again after a restart a replay.
 */
export const relayingRequests = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  notice: LaunchNotice,
) => {
  const { callerId, threadId } = notice;
  const requestKey = (id: OrchestrationV2RuntimeRequest["id"]) => `${callerId}:${threadId}:${id}`;
  const requestMessageId = (id: OrchestrationV2RuntimeRequest["id"]) =>
    MessageId.make(`message:launch-notice-request:${requestKey(id)}`);

  const ask = Effect.fn("LaunchNotices.askCaller")(function* (
    request: OrchestrationV2RuntimeRequest,
  ) {
    const asksUser = request.kind === "user_input";
    if (!asksUser && !isApprovalKind(request.kind)) return;
    const caller = yield* threads.getThreadShell(callerId);
    if (caller === null || caller.deletedAt !== null || caller.archivedAt !== null) return;
    const launched = `The thread you launched, ${notice.link ?? threadId},`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice-request:${requestKey(request.id)}`),
      threadId: callerId,
      messageId: requestMessageId(request.id),
      text: asksUser
        ? `${launched} asked a question. Read it with t3_pending_request action read, threadId ${threadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from your instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`
        : `${launched} is waiting for the user to approve a ${request.kind} request. Only the user can approve it; tell them if they need to act.`,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Launched thread has ${asksUser ? "a question" : "an approval"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  /** Takes back the messages the caller has not read yet. */
  const withdraw = Effect.fn("LaunchNotices.withdrawRequests")(function* (
    requests: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) {
    if (requests.length === 0) return;
    const { runs } = yield* threads.getThreadRecords(callerId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const { id } of requests) {
      const queued = runs.find((run) => run.userMessageId === requestMessageId(id));
      if (queued === undefined) continue;
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`server:launch-notice-request-cancel:${requestKey(id)}`),
        threadId: callerId,
        runId: queued.id,
      });
    }
  });

  const react = (request: OrchestrationV2RuntimeRequest) =>
    (request.status === "pending" ? ask(request) : withdraw([request])).pipe(
      Effect.ignoreCause({ log: true }),
    );

  const relay = Effect.gen(function* () {
    // Taken before the read, so a request raised between the two still arrives.
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    const { runtimeRequests } = yield* threads.getThreadRecords(threadId, ["runtimeRequests"], {
      runtimeRequestStatuses: ["pending"],
    });
    yield* Effect.forEach(runtimeRequests, react, { discard: true });
    yield* threads
      .streamStoredEventsFrom({ threadId, afterSequence, eventType: "runtime-request.updated" })
      .pipe(
        Stream.runForEach(({ event }) =>
          event.type === "runtime-request.updated" ? react(event.payload) : Effect.void,
        ),
      );
  }).pipe(Effect.ignoreCause({ log: true }));

  // The end notice points the caller at the thread, so a request message still queued goes.
  const withdrawAll = threads.getThreadRecords(threadId, ["runtimeRequests"]).pipe(
    Effect.flatMap(({ runtimeRequests }) => withdraw(runtimeRequests)),
    Effect.ignoreCause({ log: true }),
  );

  return <A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    notice.environmentId !== null
      ? wait
      : wait.pipe(Effect.raceFirst(Effect.andThen(relay, Effect.never)), Effect.tap(withdrawAll));
};
