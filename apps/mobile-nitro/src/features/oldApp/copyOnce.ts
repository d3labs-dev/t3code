import { ApkUpdater, OldAppData } from "app-t3platform";
import { Platform } from "nitro-ui-core";

import { t3Platform } from "../../platform/native.ts";

const COPIED_FILE = "old-app-copied";

/**
 * Brings over what the React Native D3 Code app left on this phone, before anything reads this
 * app's own data. Only the fork's build updates that app in place. An interrupted or failed copy
 * runs again at the next launch.
 */
export async function copyOldAppOnce(): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    if (new ApkUpdater().releasesUrl() === undefined) return;
    const platform = t3Platform();
    const old = new OldAppData();
    if (platform.readCacheFileSync(COPIED_FILE) !== undefined || !old.exists()) return;
    const { copyOldApp } = await import("./copyOldApp.ts");
    if (await copyOldApp(old, platform)) await platform.writeCacheFile(COPIED_FILE, "");
  } catch {
    console.warn("Could not copy the old app's data.");
  }
}
