import type { ScopedBotEntry } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId } from "@t3tools/contracts";

/** The environment whose Bots settings the page opens on: this device's own if it runs Bots. */
export function botsSettingsEnvironmentId(
  bots: ReadonlyArray<Pick<ScopedBotEntry, "environmentId">>,
  primaryEnvironmentId: EnvironmentId | null,
): EnvironmentId | null {
  const running = bots.map((entry) => entry.environmentId);
  return running.find((id) => id === primaryEnvironmentId) ?? running[0] ?? null;
}
