import { registerForServerPush, reportAlertReads } from "@t3tools/client-runtime/server-push";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerPush } from "app-t3platform";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { loadOrCreateDeviceId } from "../../connection/backgroundActivity.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { preferencesAtom, readPreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { serverPush } from "./serverPushNative.ts";

// The React Native app's scheme, so alerts and Bot shortcuts open in whichever app is installed.
const APP_SCHEME = "t3code-preview";

class ServerPushPhoneError extends Schema.TaggedError<ServerPushPhoneError>()(
  "ServerPushPhoneError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The phone could not ${this.operation}.`;
  }
}

const askPhone = <A>(operation: string, ask: () => Promise<A>) =>
  Effect.tryPromise({
    try: ask,
    catch: (cause) => new ServerPushPhoneError({ operation, cause }),
  });

const permissionAnswers = new Set<() => void>();

const phoneChanges = (native: ServerPush) =>
  Stream.callback<"foreground" | "preferences" | "push-token">((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const settings = () => {
          const { liveActivitiesEnabled, notificationsOnlyWhenNeeded } = readPreferences();
          return `${liveActivitiesEnabled} ${notificationsOnlyWhenNeeded}`;
        };
        let sent = settings();
        const stopPreferences = appAtomRegistry.subscribe(preferencesAtom, () => {
          const next = settings();
          if (next === sent) return;
          sent = next;
          Queue.offerUnsafe(queue, "preferences");
        });
        const stopAppState = onAppStateChange((state) => {
          if (state === "active") Queue.offerUnsafe(queue, "foreground");
        });
        const onPermissionAnswer = () => Queue.offerUnsafe(queue, "preferences");
        permissionAnswers.add(onPermissionAnswer);
        native.setPushTokenListener(() => Queue.offerUnsafe(queue, "push-token"));
        return () => {
          stopPreferences();
          stopAppState();
          permissionAnswers.delete(onPermissionAnswer);
          native.setPushTokenListener(undefined);
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  );

const alertReadChanges = (native: ServerPush) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => native.setAlertReadListener(() => Queue.offerUnsafe(queue, undefined))),
      () => Effect.sync(() => native.setAlertReadListener(undefined)),
    ),
  );

const start = Effect.fn("nitro.serverPush.start")(function* (native: ServerPush) {
  yield* reportAlertReads({
    pending: () => native.pendingAlertReads(),
    forget: (read) => native.forgetAlertRead(read),
    changes: alertReadChanges(native),
    visit: ({ environmentId, threadId }, visitedAt) =>
      askPhone("mark a thread as read", async () => {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.visit,
          { environmentId, input: { threadId, visitedAt } },
          { reportFailure: false, reportDefect: false },
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      }),
  });
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      appAtomRegistry.subscribe(
        environmentCatalog.catalogValueAtom,
        ({ isReady, entries }) => {
          if (isReady) native.setEnvironments([...entries.keys()]);
        },
        { immediate: true },
      ),
    ),
    (stop) => Effect.sync(stop),
  );
  return yield* registerForServerPush({
    deviceId: Effect.sync(loadOrCreateDeviceId),
    expoPushToken: askPhone("get its Expo push token", () =>
      native.expoPushToken(loadOrCreateDeviceId()),
    ),
    notificationsGranted: askPhone("read its notification permission", () =>
      t3Platform().getNotificationPermission(),
    ).pipe(Effect.map((permission) => permission === "granted")),
    requestNotifications: askPhone("ask to notify", () =>
      t3Platform().requestNotificationPermission(),
    ).pipe(Effect.map((permission) => permission === "granted")),
    liveActivitiesEnabled: Effect.sync(() => readPreferences().liveActivitiesEnabled),
    onlyWhenNeeded: Effect.sync(() => readPreferences().notificationsOnlyWhenNeeded),
    configure: (deviceId, userId, liveActivitiesEnabled) =>
      t3Platform().configureAndroidAgentNotifications(
        deviceId,
        userId,
        APP_SCHEME,
        liveActivitiesEnabled,
      ),
    changes: phoneChanges(native),
  });
});

/** Registers this phone with every server it connects to for as long as the atom is mounted. */
export const serverPushAtom = connectionAtomRuntime
  .atom(serverPush === null ? Effect.never : start(serverPush))
  .pipe(Atom.withLabel("nitro:server-push"));

/**
 * Asks a server to stop pushing to this phone. Call it before the phone forgets the server, while
 * the connection can still carry the request.
 */
export async function stopServerPush(environmentId: EnvironmentId): Promise<void> {
  if (serverPush === null) return;
  const registration = appAtomRegistry.get(serverPushAtom);
  if (AsyncResult.isSuccess(registration)) {
    await Effect.runPromise(registration.value.unregister(environmentId));
  }
}

export async function requestServerPushPermission(): Promise<string> {
  const permission = await t3Platform().requestNotificationPermission();
  for (const answered of permissionAnswers) answered();
  return permission;
}
