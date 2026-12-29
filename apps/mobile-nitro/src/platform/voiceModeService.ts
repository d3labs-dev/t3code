import { VoiceModeService, type VoiceModeNotification } from "app-t3voice";
import { Platform } from "nitro-ui-core";

let native: VoiceModeService | null | undefined;
const service = () =>
  (native ??= Platform.OS === "android" ? new VoiceModeService() : null) ?? null;

let running = false;

/** Whether voice mode goes on when the app leaves the screen. Only Android's service allows it. */
export const voiceModeOutlivesApp = () => running;

/** Starts the service, or updates what its notification says. Start it with the app on screen. */
export function showVoiceModeService(notification: VoiceModeNotification, onEnd: () => void) {
  if (!running) service()?.setOnEnd(onEnd);
  running = service()?.show(notification) ?? false;
}

/** Stops the service. A farewell stays behind as a notification of its own. */
export function stopVoiceModeService(farewell?: VoiceModeNotification) {
  if (!running) return;
  running = false;
  service()?.setOnEnd(undefined);
  service()?.stop(farewell);
}
