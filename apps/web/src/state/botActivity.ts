import { useAtomValue } from "@effect/atom-react";
import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import {
  activityOf,
  type BotActivity,
  createBotActivityAtoms,
  type ScopedBotEntry,
} from "@t3tools/client-runtime/state/bots";
import type { CaptainWorker } from "@t3tools/client-runtime/state/captain";
import type { BotStatus } from "@t3tools/contracts/bot";

import { botsEnvironment } from "./bots";
import { captainRequestThreadsAtom, environmentThreadShells } from "./threads";

const botActivity = createBotActivityAtoms({
  indexAtom: botsEnvironment.indexAtom,
  iconRulesAtom: botsEnvironment.iconRulesOf,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  captainWorkersAtom: environmentThreadShells.captainWorkersAtom,
  captainRequestThreadsAtom,
});

/** Keyed by `botKey`. */
export function useBotActivity(): Readonly<Record<string, BotActivity>> {
  return useAtomValue(botActivity.activityAtom);
}

export function useBotStatus(entry: ScopedBotEntry | null): BotStatus | null {
  return useAtomValue(botActivity.activityAtom, (activity) =>
    entry === null ? null : activityOf(activity, entry).status,
  );
}

export function useResolvedBotIcon(owner: BotAvatarOwner | null): string | null {
  return useAtomValue(botActivity.resolvedBotIconAtom(owner));
}

/** Keyed by `botKey`. */
export function useBotWorkers(): Readonly<Record<string, ReadonlyArray<CaptainWorker>>> {
  return useAtomValue(botActivity.workersAtom);
}
