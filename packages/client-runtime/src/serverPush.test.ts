import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "./connection/registry.ts";
import * as EnvironmentSupervisor from "./connection/supervisor.ts";
import type * as RpcSession from "./rpc/session.ts";
import { type AlertRead, reportAlertReads } from "./serverPush.ts";

const environmentId = EnvironmentId.make("home");

describe("reportAlertReads", () => {
  it.effect("keeps a read made offline until its environment connects and takes it", () =>
    Effect.gen(function* () {
      const session = yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>());
      const registry = {
        entries: yield* SubscriptionRef.make(new Map([[environmentId, {}]])),
        followStream: (
          _id: EnvironmentId,
          stream: Stream.Stream<unknown, never, EnvironmentSupervisor.EnvironmentSupervisor>,
        ) =>
          stream.pipe(
            Stream.provideService(EnvironmentSupervisor.EnvironmentSupervisor, {
              session,
            } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
          ),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];

      const read = { group: '["home","thread-1"]', readAt: Date.UTC(2026, 11, 22, 9) };
      let kept: ReadonlyArray<AlertRead> = [read];
      const attempts = yield* Queue.unbounded<unknown>();
      const taps = yield* Queue.unbounded<void>();
      const forgotten = yield* Deferred.make<void>();
      yield* reportAlertReads({
        pending: () => kept,
        forget: (done) => {
          kept = kept.filter((each) => each !== done);
          Deferred.doneUnsafe(forgotten, Effect.void);
        },
        changes: Stream.fromQueue(taps),
        visit: (thread, visitedAt) =>
          SubscriptionRef.get(session).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.as(true),
            Effect.orElseSucceed(() => false),
            Effect.tap((sent) => Queue.offer(attempts, { ...thread, visitedAt, sent })),
            Effect.flatMap((sent) => (sent ? Effect.void : Effect.fail("offline" as const))),
          ),
      }).pipe(Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry));

      const visit = { environmentId, threadId: "thread-1", visitedAt: "2026-12-22T09:00:00.000Z" };
      yield* Queue.offer(taps, undefined);
      expect(yield* Queue.take(attempts)).toEqual({ ...visit, sent: false });
      expect(kept).toEqual([read]);

      yield* SubscriptionRef.set(session, Option.some({} as unknown as RpcSession.RpcSession));
      expect(yield* Queue.take(attempts)).toEqual({ ...visit, sent: true });
      yield* Deferred.await(forgotten);
      expect(kept).toEqual([]);
    }),
  );
});
