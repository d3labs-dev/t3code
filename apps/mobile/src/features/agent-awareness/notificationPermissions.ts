import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Platform } from "react-native";
import { getMessages, msg } from "gt-react-native";

import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";

export type NotificationPermissionResult =
  | { readonly type: "unsupported" }
  | { readonly type: "granted" }
  | { readonly type: "denied"; readonly canAskAgain: boolean };

export class NotificationPermissionReadError extends Schema.TaggedError<NotificationPermissionReadError>()(
  "NotificationPermissionReadError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Failed to read notification permissions.")];
  }
}

export class NotificationPermissionRequestError extends Schema.TaggedError<NotificationPermissionRequestError>()(
  "NotificationPermissionRequestError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Failed to request notification permissions.")];
  }
}

export const requestAgentNotificationPermission: Effect.Effect<
  NotificationPermissionResult,
  NotificationPermissionReadError | NotificationPermissionRequestError
> = Effect.gen(function* () {
  const m = yield* Effect.promise(() => getMessages());
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    return { type: "unsupported" };
  }

  if (Platform.OS === "android") {
    const alertChannels = [
      { id: "agent-needs-you", name: m(msg("Needs you")), importance: "HIGH" },
      { id: "agent-updates", name: m(msg("Updates")), importance: "DEFAULT" },
    ] as const;
    yield* Effect.forEach(alertChannels, (channel) =>
      Effect.tryPromise({
        try: () =>
          Notifications.setNotificationChannelAsync(channel.id, {
            name: channel.name,
            importance: Notifications.AndroidImportance[channel.importance],
          }),
        catch: (cause) => new NotificationPermissionRequestError({ cause }),
      }),
    );
  }

  const existing = yield* Effect.tryPromise({
    try: () => Notifications.getPermissionsAsync(),
    catch: (cause) => new NotificationPermissionReadError({ cause }),
  });
  if (existing.granted) {
    return { type: "granted" };
  }

  if (!existing.canAskAgain) {
    return { type: "denied", canAskAgain: false };
  }

  const requested = yield* Effect.tryPromise({
    try: () =>
      Notifications.requestPermissionsAsync({
        ios: {
          allowAlert: true,
          allowBadge: true,
          allowSound: true,
        },
      }),
    catch: (cause) => new NotificationPermissionRequestError({ cause }),
  });
  return requested.granted
    ? { type: "granted" }
    : { type: "denied", canAskAgain: requested.canAskAgain };
});
