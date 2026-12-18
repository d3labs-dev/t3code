import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

/** A thread read from its alert's Mark as read, by its `alert_group`, at epoch milliseconds. */
export interface AndroidAlertRead {
  readonly group: string;
  readonly readAt: number;
}

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
  saveBotAvatar?(reference: string, dataUrl: string): Promise<void>;
  saveBotFaces?(facesJson: string): void;
  pendingAlertReads?(): ReadonlyArray<AndroidAlertRead>;
  forgetAlertRead?(group: string, readAt: number): void;
  addListener(event: "onAlertRead", listener: () => void): { remove(): void };
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

/** Hands a Bot portrait to the native handler, which shows it on that Bot's alerts. */
export function saveAndroidBotAvatar(reference: string, dataUrl: string): void {
  void native?.saveBotAvatar?.(reference, dataUrl).catch(() => undefined);
}

/** Replaces every face the native handler draws on alerts from Bots with a shape avatar. */
export function saveAndroidBotFaces(facesJson: string): void {
  native?.saveBotFaces?.(facesJson);
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

export function pendingAndroidAlertReads(): ReadonlyArray<AndroidAlertRead> {
  return native?.pendingAlertReads?.() ?? [];
}

export function forgetAndroidAlertRead(read: AndroidAlertRead): void {
  native?.forgetAlertRead?.(read.group, read.readAt);
}

/** Calls `listener` whenever an alert is marked read while the app runs. */
export function onAndroidAlertRead(listener: () => void): () => void {
  if (!native?.pendingAlertReads) return () => undefined;
  const subscription = native.addListener("onAlertRead", listener);
  return () => subscription.remove();
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}
