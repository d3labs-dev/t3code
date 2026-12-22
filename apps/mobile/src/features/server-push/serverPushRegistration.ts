import { registerForServerPush } from "@t3tools/client-runtime/server-push";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import { AppState } from "react-native";

import {
  type MobilePreferencesLoadError,
  MobilePreferencesStore,
} from "../../persistence/mobile-preferences";
import type { MobileSecureStorageError } from "../../persistence/mobile-secure-storage";
import * as MobileStorage from "../../persistence/mobile-storage";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { configureAndroidAgentNotifications } from "../agent-awareness/androidNotifications";
import {
  NotificationPermissionReadError,
  type NotificationPermissionRequestError,
  requestAgentNotificationPermission,
} from "../agent-awareness/notificationPermissions";
import { serverPushExpoProjectId } from "./serverPushConfig";

class ExpoPushTokenError extends Schema.TaggedError<ExpoPushTokenError>()("ExpoPushTokenError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read the Expo push token.";
  }
}

type PhoneError =
  | ExpoPushTokenError
  | NotificationPermissionReadError
  | NotificationPermissionRequestError
  | MobilePreferencesLoadError
  | MobileStorage.MobileDeviceIdGenerationError
  | MobileSecureStorageError;

let unregisterFromEnvironment: ((environmentId: EnvironmentId) => Promise<void>) | null = null;

/**
 * Asks an environment to stop pushing to this phone. Call it before the phone
 * forgets the environment, while the connection can still carry the request.
 */
export function unregisterServerPushDevice(environmentId: EnvironmentId): Promise<void> {
  return unregisterFromEnvironment?.(environmentId) ?? Promise.resolve();
}

const phoneChanges = Stream.callback<"foreground" | "preferences" | "push-token">((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let liveActivitiesEnabled: boolean | undefined;
      const preferences = appAtomRegistry.subscribe(mobilePreferencesAtom, (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        const next = result.value.liveActivitiesEnabled !== false;
        if (next === liveActivitiesEnabled) return;
        liveActivitiesEnabled = next;
        Queue.offerUnsafe(queue, "preferences");
      });
      const appState = AppState.addEventListener("change", (state) => {
        if (state === "active") Queue.offerUnsafe(queue, "foreground");
      });
      const pushToken = Notifications.addPushTokenListener(() =>
        Queue.offerUnsafe(queue, "push-token"),
      );
      return { preferences, appState, pushToken };
    }),
    ({ preferences, appState, pushToken }) =>
      Effect.sync(() => {
        preferences();
        appState.remove();
        pushToken.remove();
      }),
  ),
);

export const serverPushRegistrationLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectId = serverPushExpoProjectId();
    if (projectId === null) return;
    const storage = yield* MobileStorage.MobileStorage;
    const preferencesStore = yield* MobilePreferencesStore;
    const context = yield* Effect.context<never>();

    const { unregister } = yield* registerForServerPush<PhoneError>({
      deviceId: storage.loadOrCreateAgentAwarenessDeviceId,
      expoPushToken: Effect.tryPromise({
        try: () => Notifications.getExpoPushTokenAsync({ projectId }),
        catch: (cause) => new ExpoPushTokenError({ cause }),
      }).pipe(Effect.map(({ data }) => data)),
      notificationsGranted: Effect.tryPromise({
        try: () => Notifications.getPermissionsAsync(),
        catch: (cause) => new NotificationPermissionReadError({ cause }),
      }).pipe(Effect.map(({ granted }) => granted)),
      requestNotifications: requestAgentNotificationPermission.pipe(
        Effect.map(({ type }) => type === "granted"),
      ),
      // The settings screen's latest write, which may not have reached storage yet.
      liveActivitiesEnabled: Effect.suspend(() => {
        const current = appAtomRegistry.get(mobilePreferencesAtom);
        return AsyncResult.isSuccess(current)
          ? Effect.succeed(current.value)
          : preferencesStore.load;
      }).pipe(Effect.map((preferences) => preferences.liveActivitiesEnabled !== false)),
      configure: configureAndroidAgentNotifications,
      changes: phoneChanges,
    });

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        unregisterFromEnvironment = (environmentId) =>
          Effect.runPromiseWith(context)(unregister(environmentId));
      }),
      () =>
        Effect.sync(() => {
          unregisterFromEnvironment = null;
        }),
    );
  }),
);
