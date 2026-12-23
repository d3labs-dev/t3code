import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerPushDeviceRegistration } from "@t3tools/contracts/serverPush";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "./connection/registry.ts";
import * as EnvironmentSupervisor from "./connection/supervisor.ts";
import { request } from "./rpc/client.ts";
import { resolveThreadAlertKinds } from "./state/threadAlertKinds.ts";

const REQUEST_TIMEOUT = "10 seconds";
// Removing an environment waits on this request.
const UNREGISTER_TIMEOUT = "3 seconds";

/**
 * The identity servers stamp on their pushes. The phone's native handler drops
 * any push whose identity differs from the one it was configured with.
 */
const SERVER_PUSH_USER_ID = "server-push";

/** What only the phone can tell or do. */
export interface ServerPushPhone<E> {
  readonly deviceId: Effect.Effect<string, E>;
  readonly expoPushToken: Effect.Effect<string, E>;
  readonly notificationsGranted: Effect.Effect<boolean, E>;
  /** Asks the user if they were never asked. */
  readonly requestNotifications: Effect.Effect<boolean, E>;
  readonly liveActivitiesEnabled: Effect.Effect<boolean, E>;
  /** Whether finished turns stay quiet. A phone without the setting hears about everything. */
  readonly onlyWhenNeeded?: Effect.Effect<boolean, E>;
  /** Tells the native handler which pushes are this phone's. */
  readonly configure: (deviceId: string, userId: string, liveActivitiesEnabled: boolean) => void;
  /** Each change to what an environment needs to know. */
  readonly changes: Stream.Stream<"foreground" | "preferences" | "push-token">;
}

/** Which connected environments a registration round covers. */
type RegistrationTargets = ReadonlyArray<EnvironmentId> | "all";

const connectedSessions = Stream.unwrap(
  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
    Effect.map((supervisor) => SubscriptionRef.changes(supervisor.session)),
  ),
).pipe(Stream.filter(Option.isSome));

/** Emits an environment each time it connects. */
const environmentConnections = (registry: EnvironmentRegistry.EnvironmentRegistry["Service"]) =>
  Stream.callback<EnvironmentId>((queue) => {
    const followed = new Set<EnvironmentId>();
    return SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        Effect.forEach(
          [...entries.keys()].filter((environmentId) => !followed.has(environmentId)),
          (environmentId) => {
            followed.add(environmentId);
            return registry.followStream(environmentId, connectedSessions).pipe(
              Stream.runForEach(() => Queue.offer(queue, environmentId)),
              Effect.forkScoped,
            );
          },
          { discard: true },
        ),
      ),
    );
  });

/**
 * D3 Code fork: registers this phone with every connected environment so the
 * environment pushes agent activity itself, through Expo. Registers again on
 * each connection and each change the phone reports. Returns how to ask an
 * environment to stop.
 */
export const registerForServerPush = Effect.fn("serverPush.start")(function* <E>(
  phone: ServerPushPhone<E>,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const rounds = yield* Queue.unbounded<RegistrationTargets>();
  let expoPushToken: string | null = null;
  let permissionRequested = false;

  // The first round may prompt; later rounds only read, so a dismissed
  // prompt does not return on every foreground.
  const notificationsEnabled = Effect.suspend(() => {
    if (permissionRequested) return phone.notificationsGranted;
    permissionRequested = true;
    return phone.requestNotifications;
  });

  const makeRegistration = Effect.gen(function* () {
    const granted = yield* notificationsEnabled;
    const deviceId = yield* phone.deviceId;
    const liveActivitiesEnabled = yield* phone.liveActivitiesEnabled;
    const onlyWhenNeeded = phone.onlyWhenNeeded === undefined ? false : yield* phone.onlyWhenNeeded;
    expoPushToken ??= yield* phone.expoPushToken;
    phone.configure(deviceId, SERVER_PUSH_USER_ID, liveActivitiesEnabled);
    return {
      deviceId,
      userId: SERVER_PUSH_USER_ID,
      expoPushToken,
      preferences: {
        liveActivitiesEnabled,
        notificationsEnabled: granted,
        ...resolveThreadAlertKinds(onlyWhenNeeded),
      },
    } satisfies ServerPushDeviceRegistration;
  });

  const runRound = Effect.fn("serverPush.register")(function* (targets: RegistrationTargets) {
    const environmentIds =
      targets === "all" ? [...(yield* SubscriptionRef.get(registry.entries)).keys()] : targets;
    if (environmentIds.length === 0) return;
    const registration = yield* makeRegistration;
    yield* Effect.forEach(
      environmentIds,
      (environmentId) =>
        registry
          .run(environmentId, request(WS_METHODS.serverPushRegisterDevice, registration))
          .pipe(
            // A disconnected environment registers once its session opens.
            Effect.catchTags({ EnvironmentRpcUnavailableError: () => Effect.void }),
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not register for server push.", { environmentId, cause }),
            ),
          ),
      { concurrency: "unbounded", discard: true },
    );
  });

  yield* phone.changes.pipe(
    Stream.runForEach((change) => {
      if (change === "push-token") expoPushToken = null;
      return Queue.offer(rounds, "all");
    }),
    Effect.forkScoped,
  );

  yield* environmentConnections(registry).pipe(
    Stream.runForEach((environmentId) => Queue.offer(rounds, [environmentId])),
    Effect.forkScoped,
  );
  yield* Stream.fromQueue(rounds).pipe(
    Stream.runForEach((targets) =>
      runRound(targets).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not prepare server push registration.", cause),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  return {
    unregister: (environmentId: EnvironmentId) =>
      phone.deviceId.pipe(
        Effect.flatMap((deviceId) =>
          registry.run(environmentId, request(WS_METHODS.serverPushUnregisterDevice, { deviceId })),
        ),
        Effect.timeout(UNREGISTER_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not unregister from server push.", { environmentId, cause }),
        ),
      ),
  };
});

/** A thread read from its alert, by the alert's group, at server epoch milliseconds. */
export interface AlertRead {
  readonly group: string;
  readonly readAt: number;
}

const decodeAlertGroup = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([EnvironmentId, ThreadId])),
);

/**
 * D3 Code fork: records each thread read from its alert as a visit, as opening it would. The phone
 * keeps a read until its environment has taken it, so one made offline is sent on reconnecting.
 */
export const reportAlertReads = Effect.fn("serverPush.reportAlertReads")(function* <E>(phone: {
  readonly pending: () => ReadonlyArray<AlertRead>;
  readonly forget: (read: AlertRead) => void;
  readonly changes: Stream.Stream<unknown>;
  /** Fails while the environment is offline. */
  readonly visit: (thread: ScopedThreadRef, visitedAt: string) => Effect.Effect<unknown, E>;
}) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const report = (read: AlertRead) =>
    Option.match(decodeAlertGroup(read.group), {
      onNone: () => Effect.sync(() => phone.forget(read)),
      onSome: ([environmentId, threadId]) =>
        phone
          .visit({ environmentId, threadId }, DateTime.formatIso(DateTime.makeUnsafe(read.readAt)))
          .pipe(
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.andThen(Effect.sync(() => phone.forget(read))),
            Effect.catchCause((cause) =>
              Effect.logDebug("A read from an alert waits for its environment.", {
                environmentId,
                cause,
              }),
            ),
          ),
    });
  yield* Stream.merge(phone.changes, environmentConnections(registry)).pipe(
    Stream.runForEach(() =>
      Effect.forEach(phone.pending(), report, { concurrency: "unbounded", discard: true }),
    ),
    Effect.forkScoped,
  );
});
