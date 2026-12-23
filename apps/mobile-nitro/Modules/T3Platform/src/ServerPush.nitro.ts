import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/ServerPush";

/** A thread read from its alert's Mark as read, by its `alert_group`, at server epoch milliseconds. */
export interface AlertRead {
  readonly group: string;
  readonly readAt: number;
}

/** Pushes that the user's own servers send to D3 Code, the fork's Android build, through Expo. */
@Android({ language: "kotlin", implementation: { className: "HybridServerPush" } })
export declare class ServerPush extends HybridObject {
  public constructor();

  /** Whether this build names the Expo project its pushes come through; only D3 Code does. */
  isEnabled(): boolean;

  /** The Expo token servers push to. Asking also tells Expo the phone's current Google token. */
  expoPushToken(deviceId: string): Promise<string>;

  /** Calls `listener` after Google replaces the phone's token. */
  setPushTokenListener(listener: (() => void) | undefined): void;

  /** Drops pushes about any other environment, such as one removed while it was offline. */
  setEnvironments(environmentIds: string[]): void;

  /** Keeps a Bot's photo (a base64 data URL) for alerts that name its `avatar:` reference. */
  saveBotAvatar(reference: string, dataUrl: string): Promise<void>;

  /** Replaces the drawn faces of Bots, as a JSON object keyed by Bot id. */
  saveBotFaces(facesJson: string): void;

  /** Reads that no server knows about yet. */
  pendingAlertReads(): AlertRead[];

  forgetAlertRead(read: AlertRead): void;

  /** Calls `listener` whenever an alert is marked read while the app runs. */
  setAlertReadListener(listener: (() => void) | undefined): void;
}
