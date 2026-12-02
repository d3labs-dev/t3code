import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type BotAttention,
  type BotsIndex,
  type ScopedBotEntry,
  type ScopedCodingThreadSupervisor,
  botAttentionByKey,
  createBotsEnvironmentAtoms,
  indexBotsAcrossEnvironments,
} from "@t3tools/client-runtime/state/bots";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type {
  BotContextRecord,
  BotId,
  BotListResult,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  botContextRecord,
  collectComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentQuery } from "./query";
import { environmentThreadShells } from "./threads";

export const botsEnvironment = createBotsEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_BOTS_INDEX: BotsIndex = indexBotsAcrossEnvironments([]);

// Every emission decodes fresh objects, so equal rosters must compare structurally to keep the index.
// A roster outlives its connection, so Bot chats stay hidden while their environment reconnects.
const botListResultsAtom = Atom.make((get) => {
  const entries: Array<readonly [EnvironmentId, BotListResult]> = [];
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const result = AsyncResult.getOrElse(
      get(botsEnvironment.botsLive({ environmentId, input: { includeArchived: true } })),
      () => null,
    );
    if (result !== null) entries.push([environmentId, result]);
  }
  return entries;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-bots:list-results"));

const botsIndexAtom = Atom.make((get): BotsIndex => {
  const entries = get(botListResultsAtom);
  return entries.length === 0 ? EMPTY_BOTS_INDEX : indexBotsAcrossEnvironments(entries);
}).pipe(Atom.withLabel("web-bots:index"));

const botAttentionAtom = Atom.make((get): Readonly<Record<string, BotAttention>> =>
  botAttentionByKey(get(botsIndexAtom), (thread) =>
    get(environmentThreadShells.quietThreadShellAtom(thread)),
  ),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-bots:attention"));

const NULL_ATOM = Atom.make(null).pipe(Atom.withLabel("web-bots:null"));

const botByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ScopedBotEntry | null => get(botsIndexAtom).botByThreadKey.get(threadKey) ?? null,
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`web-bots:by-thread:${threadKey}`)),
);

const supervisorByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ScopedCodingThreadSupervisor | null =>
      get(botsIndexAtom).supervisorByCodingThreadKey.get(threadKey) ?? null,
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`web-bots:supervisor:${threadKey}`)),
);

export function useBotsIndex(): BotsIndex {
  return useAtomValue(botsIndexAtom);
}

export function readBotsIndex(): BotsIndex {
  return appAtomRegistry.get(botsIndexAtom);
}

/** Keyed by `botKey`. */
export function useBotAttention(): Readonly<Record<string, BotAttention>> {
  return useAtomValue(botAttentionAtom);
}

/** The records a message needs for the Bots its text mentions; a Bot gone from the machine gets none. */
export function mentionedBotContexts(
  environmentId: EnvironmentId,
  text: string,
): BotContextRecord[] {
  const mentioned = new Set<string>(
    collectComposerContextReferences(text).map(({ contextId }) => contextId),
  );
  // The composer's @ menu subscribes to the roster, so it is loaded whenever a message is sent.
  return appAtomRegistry.get(botsIndexAtom).bots.flatMap((entry) => {
    if (entry.environmentId !== environmentId) return [];
    const record = botContextRecord(entry.bot);
    return mentioned.has(record.contextId) ? [record] : [];
  });
}

export function useBotForThread(ref: ScopedThreadRef | null): ScopedBotEntry | null {
  return useAtomValue(ref === null ? NULL_ATOM : botByThreadKeyAtom(scopedThreadKey(ref)));
}

export function useSupervisorForThread(
  ref: ScopedThreadRef | null,
): ScopedCodingThreadSupervisor | null {
  return useAtomValue(ref === null ? NULL_ATOM : supervisorByThreadKeyAtom(scopedThreadKey(ref)));
}

export function useBotDetail(environmentId: EnvironmentId, botId: BotId) {
  return useEnvironmentQuery(botsEnvironment.botDetail({ environmentId, input: { botId } }));
}

export function useBotSkillLibrary(environmentId: EnvironmentId, botId: BotId) {
  return useEnvironmentQuery(botsEnvironment.botSkillLibrary({ environmentId, input: { botId } }));
}

export function useBotExchanges(environmentId: EnvironmentId, botId: BotId) {
  return useEnvironmentQuery(botsEnvironment.botExchanges({ environmentId, input: { botId } }));
}
