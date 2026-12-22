import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/ApkUpdater";

/** Downloads and installs new versions of D3 Code, the fork's sideloaded Android build. */
@Android({ language: "kotlin", implementation: { className: "HybridApkUpdater" } })
export declare class ApkUpdater extends HybridObject {
  public constructor();

  /** The GitHub releases API this build updates from; `undefined` in every build but D3 Code. */
  releasesUrl(): string | undefined;

  installedVersionCode(): number;

  /** Downloads the APK at `url`, replacing an earlier download. `onProgress` gets whole percents. */
  download(url: string, onProgress: (percent: number) => void): Promise<void>;

  /** Opens Android's installer on the downloaded APK. Android ignores this from the background. */
  openInstaller(): void;

  removeDownload(): Promise<void>;
}
