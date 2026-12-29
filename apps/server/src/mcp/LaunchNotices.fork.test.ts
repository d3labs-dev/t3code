import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderThread,
  makeRun,
  makeThread,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as LaunchNotices from "./LaunchNotices.ts";

const now = DateTime.makeUnsafe(0);
const callerId = ThreadId.make("thread:caller");
const threadId = ThreadId.make("thread:launched");
const runId = RunId.make("run:launched");
const projectId = ProjectId.make("project:here");

it.effect("a caller waiting on a launch notice hears its thread's questions and approvals", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    for (const [id, activeRunId] of [
      [callerId, RunId.make("run:caller")],
      [threadId, runId],
    ] as const)
      yield* eventSink.write({
        events: [
          threadCreatedEvent(`event:${id}`, makeThread(id, now, { projectId })),
          providerThreadUpdatedEvent(
            `event:provider:${id}`,
            makeProviderThread(id, ProviderThreadId.make(`provider:${id}`), now),
          ),
          runEvent(
            `event:${activeRunId}`,
            "run.created",
            makeRun(id, activeRunId, now, {
              status: "running",
              providerThreadId: ProviderThreadId.make(`provider:${id}`),
            }),
          ),
        ],
      });
    const raise = (
      name: string,
      kind: OrchestrationV2RuntimeRequest["kind"],
      status: OrchestrationV2RuntimeRequest["status"] = "pending",
    ) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`event:${name}:${status}`),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: RuntimeRequestId.make(name),
              nodeId: NodeId.make(`node:${name}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind,
              status,
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: status === "pending" ? null : now,
            },
          },
        ],
      });
    /** What the caller still has queued once the thread's last request reached it. */
    const queuedAfter = (type: "run.created" | "run.updated", count: number) =>
      Effect.gen(function* () {
        yield* eventSink.stream({ afterSequence: 0 }).pipe(
          Stream.filter(
            ({ event }) =>
              event.threadId === callerId &&
              event.type === type &&
              event.payload.id !== RunId.make("run:caller"),
          ),
          Stream.take(count),
          Stream.runDrain,
        );
        const { runs, messages } = yield* threads.getThreadRecords(callerId, ["runs", "messages"]);
        const queued = new Set(
          runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        );
        return messages.filter((message) => queued.has(message.id)).map(({ text }) => text);
      });

    // Raised before the wait begins, as while the server was down.
    yield* raise("request:earlier", "command");
    yield* (yield* LaunchNotices.LaunchNotices).watch({
      callerId,
      environmentId: null,
      threadId,
      projectId,
      runId,
      link: null,
    });
    expect(yield* queuedAfter("run.created", 1)).toEqual([
      expect.stringContaining("is waiting for the user to approve a command request"),
    ]);

    yield* raise("request:question", "user_input");
    const question = expect.stringContaining(
      `asked a question. Read it with t3_pending_request action read, threadId ${threadId}, and requestId request:question.`,
    );
    expect(yield* queuedAfter("run.created", 2)).toEqual([expect.any(String), question]);

    // Answered before the caller read its message: the message is taken back.
    yield* raise("request:earlier", "command", "resolved");
    expect(yield* queuedAfter("run.updated", 1)).toEqual([question]);
  }).pipe(
    Effect.provide(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "launch-notice-requests",
        adapterRegistry: ProviderAdapterRegistry.layerSingle(
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId: TEST_PROVIDER_INSTANCE_ID,
            driver: TEST_PROVIDER_DRIVER,
            model: TEST_MODEL_SELECTION.model,
            cwd: process.cwd(),
            capabilities: CodexProviderCapabilities,
            turns: [],
          }),
        ),
      }),
    ),
  ),
);
