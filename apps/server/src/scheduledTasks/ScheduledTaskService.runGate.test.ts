import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const NOW_MS = Date.parse("2026-12-02T12:00:00.000Z");
const projectId = ProjectId.make("project:gate");
const threadId = ThreadId.make("thread:gate");

const task = (id: string): ScheduledTaskUpsertInput => ({
  id: ScheduledTaskId.make(id),
  title: "Owned check",
  prompt: "Check quietly.",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId,
  threadMode: "fresh_session",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
});

/** A scheduled task service whose scheduler pass the test runs by hand, recording each send. */
const gateHarness = Effect.gen(function* () {
  yield* TestClock.setTime(NOW_MS);
  const sent = yield* Ref.make<ReadonlyArray<string>>([]);
  const passes = new Map<string, Effect.Effect<void>>();
  const layer = ScheduledTaskService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ deletedAt: null, archivedAt: null, projectId } as never),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
          sendToThread: (input) =>
            Ref.update(sent, (all) => [...all, input.scheduledTaskId ?? ""]).pipe(
              Effect.as({} as never),
            ),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        NodeCrypto.layer,
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, runDueWork: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              passes.set(name, runDueWork.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
      ),
    ),
  );
  const pass = Effect.suspend(() => passes.get("scheduled-tasks")!);
  return { sent, pass, layer };
});

it.effect(
  "an owner's gate skips its scheduled occurrence without sending, then lets one send",
  () =>
    Effect.gen(function* () {
      const { sent, pass, layer } = yield* gateHarness;
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const allowed = yield* Ref.make(false);
        yield* service.registerRunGate("owner:", () => Ref.get(allowed));
        yield* service.upsert(task("owner:check"));
        yield* service.upsert(task("someone-else:check"));

        yield* TestClock.adjust("61 seconds");
        yield* pass;
        const afterSkip = yield* Ref.get(sent);
        const { tasks } = yield* service.list();
        const owned = tasks.find((candidate) => candidate.id === "owner:check");

        yield* Ref.set(allowed, true);
        yield* TestClock.adjust("61 seconds");
        yield* pass;

        expect(afterSkip).toEqual(["someone-else:check"]);
        expect(owned).toMatchObject({ runCount: 0, lastRunStatus: "never" });
        expect(Date.parse(owned!.nextRunAt!)).toBeGreaterThan(NOW_MS + 61_000);
        expect((yield* Ref.get(sent)).slice(1).toSorted()).toEqual([
          "owner:check",
          "someone-else:check",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a gate that crashes skips only its own task, and other tasks still send", () =>
  Effect.gen(function* () {
    const { sent, pass, layer } = yield* gateHarness;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.registerRunGate("owner:", () => Effect.die("gate crashed"));
      yield* service.upsert(task("owner:check"));
      yield* service.upsert(task("someone-else:check"));

      yield* TestClock.adjust("61 seconds");
      yield* pass;
      yield* TestClock.adjust("61 seconds");
      yield* pass;
    }).pipe(Effect.provide(layer));

    expect(yield* Ref.get(sent)).toEqual(["someone-else:check", "someone-else:check"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("Run now sends an owned task even when its gate would skip it", () =>
  Effect.gen(function* () {
    const { sent, layer } = yield* gateHarness;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.registerRunGate("owner:", () => Effect.succeed(false));
      yield* service.upsert(task("owner:check"));
      yield* service.runNow({ id: ScheduledTaskId.make("owner:check") });
    }).pipe(Effect.provide(layer));

    expect(yield* Ref.get(sent)).toEqual(["owner:check"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
