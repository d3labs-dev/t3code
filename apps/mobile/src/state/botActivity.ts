import { useAtomValue } from "@effect/atom-react";
import { type BotAttention, createBotActivityAtoms } from "@t3tools/client-runtime/state/bots";

import { botsEnvironment } from "./bots";
import { environmentThreadShells } from "./threads";

const botActivity = createBotActivityAtoms({
  indexAtom: botsEnvironment.indexAtom,
  threadShellAtom: environmentThreadShells.quietThreadShellAtom,
});

/** Keyed by `botKey`. */
export function useBotAttention(): Readonly<Record<string, BotAttention>> {
  return useAtomValue(botActivity.attentionAtom);
}

export function useRunningCodingThreadKeys(): ReadonlySet<string> {
  return useAtomValue(botActivity.runningCodingThreadKeysAtom);
}
