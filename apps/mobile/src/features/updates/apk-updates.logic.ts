import type { ExpoConfig } from "expo/config";

export interface ApkUpdateConfig {
  readonly releasesUrl: string;
  readonly installedVersionCode: number;
}

/** Set by custom-android-release.ts only in the fork's sideloaded Android builds. */
export function resolveApkUpdateConfig(
  expoConfig: Pick<ExpoConfig, "android" | "extra"> | null | undefined,
): ApkUpdateConfig | null {
  const releasesUrl: unknown = expoConfig?.extra?.apkUpdates?.releasesUrl;
  const installedVersionCode = expoConfig?.android?.versionCode;
  if (typeof releasesUrl !== "string" || installedVersionCode === undefined) return null;
  return { releasesUrl, installedVersionCode };
}
