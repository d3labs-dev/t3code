import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/VoiceModeService";

export interface VoiceModeNotification {
  readonly title: string;
  readonly text: string;
  /** The button that ends voice mode; a farewell has none. */
  readonly endLabel?: string;
}

/** Lets voice mode listen and speak while the app is out of sight, with a notification to show it. */
@Android({ language: "kotlin", implementation: { className: "HybridVoiceModeService" } })
export declare class VoiceModeService extends HybridObject {
  public constructor();

  /** Starts it, or updates its notification. Returns whether it runs; only D3 Code declares it. */
  show(notification: VoiceModeNotification): boolean;

  /** Stops it and removes its notification. `farewell` stays until the person dismisses it. */
  stop(farewell: VoiceModeNotification | undefined): void;

  /** Calls `listener` when End is pressed in the notification. */
  setOnEnd(listener: (() => void) | undefined): void;
}
