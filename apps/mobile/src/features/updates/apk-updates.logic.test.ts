import { describe, expect, it } from "vite-plus/test";

import { resolveApkUpdateConfig } from "./apk-updates.logic";

describe("resolveApkUpdateConfig", () => {
  it("requires both the releases URL and the installed version code", () => {
    const releasesUrl = "https://api.github.com/repos/owner/repo/releases";
    expect(
      resolveApkUpdateConfig({
        android: { versionCode: 7 },
        extra: { apkUpdates: { releasesUrl } },
      }),
    ).toEqual({ releasesUrl, installedVersionCode: 7 });
    expect(resolveApkUpdateConfig({ android: { versionCode: 7 }, extra: {} })).toBeNull();
    expect(resolveApkUpdateConfig({ extra: { apkUpdates: { releasesUrl } } })).toBeNull();
  });
});
