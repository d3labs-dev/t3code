import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { GroupedRow } from "../../ui/Grouped.tsx";
import {
  apkUpdateAtom,
  apkUpdatesEnabled,
  checkForApkUpdate,
  installApkUpdate,
} from "./apkUpdates.ts";

export function ApkUpdateRow() {
  const m = useMessages();
  const update = useAtomValue(apkUpdateAtom);
  if (!apkUpdatesEnabled) return null;

  switch (update.status) {
    case "idle":
    case "current":
      return (
        <GroupedRow
          icon="arrow.clockwise"
          title={m(msg("Check for updates"))}
          {...(update.status === "current" ? { detail: m(msg("Up to date")) } : {})}
          onPress={() => void checkForApkUpdate("manual")}
        />
      );
    case "checking":
      return <GroupedRow icon="arrow.clockwise" title={m(msg("Checking for updates…"))} disabled />;
    case "available":
      return (
        <GroupedRow
          icon="arrow.down.circle"
          title={m(msg("Install update"))}
          subtitle={`${update.release.versionName} · ${formatBytes(update.release.sizeBytes)}`}
          onPress={() => void installApkUpdate(update.release)}
        />
      );
    case "downloading":
      return (
        <GroupedRow
          icon="arrow.down.circle"
          title={m(msg("Downloading update…"))}
          subtitle={update.release.versionName}
          detail={`${update.percent}%`}
          disabled
        />
      );
  }
}
