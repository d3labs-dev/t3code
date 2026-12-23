import {
  type ApkRelease,
  decodeGitHubReleases,
  findNewerApkRelease,
} from "@t3tools/client-runtime/apk-updates";
import {
  type AtomCommandResult,
  reportAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { ApkUpdater } from "app-t3platform";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { m } from "../../i18n/messages.ts";
import {
  currentAppState,
  lastBackgroundDurationMs,
  onAppStateChange,
} from "../../platform/deviceSignals.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { flushComposerDrafts } from "../../state/composerDrafts.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";

export type ApkUpdateState =
  | { readonly status: "idle" }
  | { readonly status: "checking" }
  | { readonly status: "current" }
  | { readonly status: "available"; readonly release: ApkRelease }
  | { readonly status: "downloading"; readonly release: ApkRelease; readonly percent: number };

const RECHECK_AFTER_BACKGROUND_MS = 15 * 60_000;

function createUpdater() {
  if (Platform.OS !== "android") return null;
  const native = new ApkUpdater();
  const releasesUrl = native.releasesUrl();
  return releasesUrl === undefined ? null : { native, releasesUrl };
}

const updater = createUpdater();

export const apkUpdatesEnabled = updater !== null;

export const apkUpdateAtom = Atom.make<ApkUpdateState>({ status: "idle" }).pipe(Atom.keepAlive);

let promptedVersionCode: number | undefined;

const readState = () => appAtomRegistry.get(apkUpdateAtom);
const setState = (state: ApkUpdateState) => appAtomRegistry.set(apkUpdateAtom, state);

function isBusy({ status }: ApkUpdateState): boolean {
  return status === "checking" || status === "downloading";
}

/** Checks at launch, and when the app returns after a long time in the background. */
export function installApkUpdateChecks(): void {
  if (updater === null) return;
  // Nothing installs at launch, so an APK still here is from a finished or abandoned update.
  void updater.native.removeDownload();
  void checkForApkUpdate("automatic");
  onAppStateChange((state) => {
    if (state !== "active") return;
    if ((lastBackgroundDurationMs() ?? 0) < RECHECK_AFTER_BACKGROUND_MS) return;
    void checkForApkUpdate("automatic");
  });
}

/** An automatic check offers each release once and fails quietly; a manual one reports failures. */
export async function checkForApkUpdate(trigger: "automatic" | "manual"): Promise<void> {
  const previous = readState();
  if (updater === null || isBusy(previous)) return;
  setState({ status: "checking" });

  const result = await settlePromise(async () => {
    const response = await fetch(`${updater.releasesUrl}?per_page=10`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return findNewerApkRelease(
      decodeGitHubReleases(await response.json()),
      updater.native.installedVersionCode(),
    );
  });

  if (result._tag === "Failure") {
    setState(previous);
    reportFailure(result, trigger === "manual" ? m(msg("Update check failed")) : undefined);
    return;
  }
  const release = result.value;
  if (release === undefined) {
    setState({ status: "current" });
    return;
  }
  setState({ status: "available", release });
  if (trigger === "manual" || promptedVersionCode === release.versionCode) return;
  promptedVersionCode = release.versionCode;
  const confirmed = await confirmAlert({
    title: m(msg("Update available")),
    message: m(
      msg`${{ version: release.versionName }} is ready to download (${{ size: formatBytes(release.sizeBytes) }}). Android's installer opens when the download finishes.`,
    ),
    confirmTitle: m(msg("Update")),
  });
  if (confirmed) await installApkUpdate(release);
}

/** Android asks the user to confirm; a confirmed install replaces this process. */
export async function installApkUpdate(release: ApkRelease): Promise<void> {
  if (updater === null || isBusy(readState())) return;
  setState({ status: "downloading", release, percent: 0 });

  const result = await settlePromise(async () => {
    await updater.native.download(release.downloadUrl, (percent) =>
      setState({ status: "downloading", release, percent }),
    );
    await flushComposerDrafts();
    await waitUntilForeground();
    updater.native.openInstaller();
  });

  // The app only sees this state if the user dismisses the installer, so offer the update again.
  setState({ status: "available", release });
  reportFailure(result, m(msg("Update failed")));
}

/** Android ignores an installer opened from the background. */
function waitUntilForeground(): Promise<void> {
  if (currentAppState() === "active") return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onAppStateChange((state) => {
      if (state !== "active") return;
      stop();
      resolve();
    });
  });
}

function reportFailure(
  result: AtomCommandResult<unknown, unknown>,
  alertTitle: string | undefined,
): void {
  if (result._tag !== "Failure") return;
  reportAtomCommandResult(result, { label: "android apk update" });
  if (alertTitle === undefined) return;
  const error = squashAtomCommandFailure(result);
  const text = error instanceof Error ? error.message : String(error);
  // Kotlin errors arrive as "java.io.IOException: reason" followed by their stack trace.
  void showAlert(alertTitle, text.split("\n")[0]!.replace(/^(?:\w+\.)+\w+: /, ""));
}
