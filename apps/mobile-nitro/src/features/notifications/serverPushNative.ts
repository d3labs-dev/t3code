import { ServerPush } from "app-t3platform";
import { Platform } from "nitro-ui-core";

function enabledServerPush(): ServerPush | null {
  if (Platform.OS !== "android") return null;
  const native = new ServerPush();
  return native.isEnabled() ? native : null;
}

/**
 * D3 Code fork: pushes from the user's own servers, or null in a build without them. They own the
 * phone's notification identity, so T3 Connect must neither replace nor clear it.
 */
export const serverPush = enabledServerPush();
