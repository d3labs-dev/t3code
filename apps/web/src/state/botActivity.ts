import { useAtomValue } from "@effect/atom-react";
import { type BotAttention, createBotActivityAtoms } from "@t3tools/client-runtime/state/bots";
import type { LeadWorker } from "@t3tools/client-runtime/state/lead";

import { botsEnvironment } from "./bots";
import { environmentThreadShells } from "./threads";

const botActivity = createBotActivityAtoms({
  indexAtom: botsEnvironment.indexAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
  leadWorkersAtom: environmentThreadShells.leadWorkersAtom,
});

/** Keyed by `botKey`. */
export function useBotAttention(): Readonly<Record<string, BotAttention>> {
  return useAtomValue(botActivity.attentionAtom);
}

/** Keyed by `botKey`. */
export function useBotWorkers(): Readonly<Record<string, ReadonlyArray<LeadWorker>>> {
  return useAtomValue(botActivity.workersAtom);
}
