import { useAtomValue } from "@effect/atom-react";
import {
  type BotAttention,
  botAttentionByKey,
  runningCodingThreadKeys,
} from "@t3tools/client-runtime/state/bots";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import { botsIndexAtom } from "./bots";
import { environmentThreadShells } from "./threads";

const botAttentionAtom = Atom.make((get): Readonly<Record<string, BotAttention>> =>
  botAttentionByKey(get(botsIndexAtom), (thread) =>
    get(environmentThreadShells.quietThreadShellAtom(thread)),
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-bots:attention"));

const runningCodingThreadKeysAtom = Atom.make((get) =>
  runningCodingThreadKeys(get(botsIndexAtom), (thread) =>
    get(environmentThreadShells.quietThreadShellAtom(thread)),
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-bots:running-coding-threads"));

/** Keyed by `botKey`. */
export function useBotAttention(): Readonly<Record<string, BotAttention>> {
  return useAtomValue(botAttentionAtom);
}

export function useRunningCodingThreadKeys(): ReadonlySet<string> {
  return useAtomValue(runningCodingThreadKeysAtom);
}
