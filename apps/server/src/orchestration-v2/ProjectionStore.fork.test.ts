import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import { BOT_MENTION_NOTICE_PREFIX } from "@t3tools/shared/botPrompts";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const MENTION_NOTICE = `${BOT_MENTION_NOTICE_PREFIX} Fix login (thread-source). This is a notice, not a task.]\n\nAsk Kelsier to review this.`;
const providerInstanceId = modelSelection.instanceId;

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  it.effect.each([
    ["a Bot mention notice", "agent", "server", undefined, true, ` \u00a0${MENTION_NOTICE}`],
    ["a typed mention header", "user", "web", undefined, false, MENTION_NOTICE],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = name.replaceAll(/\W+/g, "-");
        const threadId = ThreadId.make(`thread:projection-shell-silent:${key}`);
        const runId = RunId.make(`run:projection-shell-silent:${key}`);
        const messageId = MessageId.make(`message:projection-shell-silent:${key}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:projection-shell-silent"),
            title: "Idle compaction",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:message`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy,
            creationSource,
            ...(idleCompaction === undefined ? {} : { idleCompaction }),
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`node:projection-shell-silent:${key}`),
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        const presented = Effect.gen(function* () {
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          );
          const memoryShell = ProjectionStore.threadShellFromProjection(
            yield* projectionStore.getThreadProjection(threadId),
          );
          return [sqlShell, memoryShell].map((shell) => ({
            latestRunId: shell?.latestRunId ?? null,
            activityRunStatus: shell?.activityRunStatus ?? null,
            activeRunId: shell?.activeRunId ?? null,
            latestUserMessageAt: shell?.latestUserMessageAt != null,
          }));
        });
        const visible = {
          latestRunId: runId,
          activityRunStatus: "running" as const,
          activeRunId: runId,
          latestUserMessageAt: true,
        };
        const hidden = {
          latestRunId: null,
          activityRunStatus: null,
          activeRunId: null,
          latestUserMessageAt: false,
        };
        assert.deepStrictEqual(yield* presented, [
          silent ? hidden : visible,
          silent ? hidden : visible,
        ]);

        // A follow-up removed before it started stays latest unless a visible run outlives it.
        const removedRunId = RunId.make(`run:projection-shell-silent:${key}:removed`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:removed`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* projectionStore.getThreadProjection(threadId)).runs[0]!,
            id: removedRunId,
            ordinal: 2,
            userMessageId: MessageId.make(`message:projection-shell-silent:${key}:removed`),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        });
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          silent ? [removedRunId, removedRunId] : [runId, runId],
        );

        // A run that fails outright, e.g. on a provider error, needs the user too.
        const running = (yield* projectionStore.getThreadProjection(threadId)).runs[0]!;
        const setRunStatus = (status: "failed" | "running") =>
          projectionStore.apply({
            id: EventId.make(`event:projection-shell-silent:${key}:run-${status}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...running, status, completedAt: status === "failed" ? now : null },
          });
        yield* setRunStatus("failed");
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          [runId, runId],
        );
        yield* setRunStatus("running");

        // Claude can finish the run successfully even when its /compact failed.
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:failure`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:projection-shell-silent:${key}:compaction`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "compaction",
            driver,
            status: "failed",
            title: "Context compaction failed",
            summary: "Not enough messages to compact.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        // A failure needs the user, so it surfaces even though its prompt stays hidden.
        assert.deepStrictEqual(
          yield* presented,
          [visible, visible].map((shell) =>
            silent ? { ...shell, latestUserMessageAt: false } : shell,
          ),
        );
      }),
  );

  it.effect.each([
    ["mention", MENTION_NOTICE, "NO_REPLY", true],
    ["mention", MENTION_NOTICE, "  **NO_REPLY.**  ", true],
    ["mention", MENTION_NOTICE, "```\nNO_REPLY\n```", true],
    ["mention", MENTION_NOTICE, "", true],
    ["mention", MENTION_NOTICE, "Noted. I'll review it when you ask.", false],
  ] as const)(
    "keeps a completed Bot %s out of the shell unless it replies %j",
    ([kind, prompt, reply, silent]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = `${kind}-${reply.replaceAll(/\W+/g, "-")}-${silent}`;
        const threadId = ThreadId.make(`thread:projection-shell-mention:${key}`);
        const runId = RunId.make(`run:projection-shell-mention:${key}`);
        const promptId = MessageId.make(`message:projection-shell-mention:${key}:prompt`);
        const message = {
          threadId,
          runId,
          nodeId: null,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        };
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-mention:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:projection-shell-mention"),
            title: "Kelsier",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-mention:${key}:prompt`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...message,
            id: promptId,
            createdBy: "agent",
            creationSource: "server",
            role: "user",
            text: prompt,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-mention:${key}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`node:projection-shell-mention:${key}`),
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: promptId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-mention:${key}:reply`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...message,
            id: MessageId.make(`message:projection-shell-mention:${key}:reply`),
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: reply,
          },
        });

        const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        const memoryShell = ProjectionStore.threadShellFromProjection(
          yield* projectionStore.getThreadProjection(threadId),
        );
        assert.deepStrictEqual(
          [sqlShell, memoryShell].map((shell) => ({
            latestRunId: shell?.latestRunId ?? null,
            latestUserMessageAt: shell?.latestUserMessageAt ?? null,
          })),
          Array.from({ length: 2 }, () => ({
            latestRunId: silent ? null : runId,
            latestUserMessageAt: null,
          })),
        );
      }),
  );
});
