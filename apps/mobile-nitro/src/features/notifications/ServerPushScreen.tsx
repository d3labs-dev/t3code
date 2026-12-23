import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { showAlert } from "../../ui/uikit.ts";
import { ActionRow, SettingsPage, ToggleRow } from "../settings/controls.tsx";
import {
  alertOpenSettings,
  isAndroidLiveUpdateSettingsSupported,
} from "../settings/NotificationsScreen.tsx";
import { requestServerPushPermission } from "./serverPush.ts";

/** D3 Code fork: Settings → Notifications when the user's own servers push, without T3 Connect. */
export function ServerPushScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const [permission, setPermission] = useState<string | null>(null);
  const liveUpdates = isAndroidLiveUpdateSettingsSupported();

  useEffect(() => {
    let current = true;
    const read = () =>
      void t3Platform()
        .getNotificationPermission()
        .then((next) => {
          if (current) setPermission(next);
        });
    read();
    const stop = onAppStateChange((state) => {
      if (state === "active") read();
    });
    return () => {
      current = false;
      stop();
    };
  }, []);

  const allowNotifications = async () => {
    const next = permission === "denied" ? permission : await requestServerPushPermission();
    setPermission(next);
    if (next === "granted") return;
    await alertOpenSettings(
      mNow(msg("Notifications disabled")),
      mNow(msg("Notifications were denied for this app. Open Settings to enable them.")),
    );
  };

  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Agent activity"))}>
        <ToggleRow
          title={m(msg("Device Notifications"))}
          description={m(
            msg("Approvals, questions and finished work, from every environment on this device"),
          )}
          value={permission === null ? null : permission === "granted"}
          onChange={(value) =>
            void (value
              ? allowNotifications()
              : alertOpenSettings(
                  mNow(msg("Disable notifications")),
                  mNow(
                    msg`Open system Settings to disable notifications for ${{ product: "D3 Code" }}.`,
                  ),
                ))
          }
        />
        <ToggleRow
          title={m(msg("Only when a thread needs you"))}
          description={m(msg("Approvals, questions and failures. Finished turns stay quiet."))}
          value={preferencesLoaded ? preferences.notificationsOnlyWhenNeeded : null}
          onChange={(notificationsOnlyWhenNeeded) =>
            void savePreferences({ notificationsOnlyWhenNeeded })
          }
        />
        <ToggleRow
          title={liveUpdates ? m(msg("Agent Live Updates")) : m(msg("Ongoing Agent Activity"))}
          description={m(
            msg("Show running agents and pending approvals in an ongoing notification"),
          )}
          value={preferencesLoaded ? preferences.liveActivitiesEnabled : null}
          onChange={(liveActivitiesEnabled) => void savePreferences({ liveActivitiesEnabled })}
        />
        {liveUpdates ? (
          <ActionRow
            icon="bolt.circle"
            title={m(msg("Live Update Settings"))}
            onPress={() => {
              if (t3Platform().openAndroidLiveUpdateSettings()) return;
              void showAlert(
                mNow(msg("Couldn't open Settings")),
                mNow(
                  msg`Open Android Settings, select ${{ product: "D3 Code" }}, then enable Live Updates in Notifications.`,
                ),
              );
            }}
          />
        ) : null}
      </GroupedSection>
    </SettingsPage>
  );
}
