import {
  type EnvironmentId,
  type ServerPushDeviceRegistration,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "./connection/registry.ts";
import * as EnvironmentSupervisor from "./connection/supervisor.ts";
import { request } from "./rpc/client.ts";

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
    expoPushToken ??= yield* phone.expoPushToken;
    phone.configure(deviceId, SERVER_PUSH_USER_ID, liveActivitiesEnabled);
    return {
      deviceId,
      userId: SERVER_PUSH_USER_ID,
      expoPushToken,
      preferences: {
        liveActivitiesEnabled,
        notificationsEnabled: granted,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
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

  const followedEnvironments = new Set<EnvironmentId>();
  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.runForEach((entries) =>
      Effect.forEach(
        [...entries.keys()].filter((environmentId) => !followedEnvironments.has(environmentId)),
        (environmentId) => {
          followedEnvironments.add(environmentId);
          return registry.followStream(environmentId, connectedSessions).pipe(
            Stream.runForEach(() => Queue.offer(rounds, [environmentId])),
            Effect.forkScoped,
          );
        },
        { discard: true },
      ),
    ),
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
