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
  runningCodingThreadKeys,
} from "@t3tools/client-runtime/state/bots";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  EnvironmentId,
  ThreadId,
  type BotIconRules,
  type BotId,
  type BotListResult,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";

export const botsEnvironment = createBotsEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

const EMPTY_BOTS_INDEX: BotsIndex = indexBotsAcrossEnvironments([]);

const rosterAtom = (environmentId: EnvironmentId) =>
  botsEnvironment.botsLive({ environmentId, input: { includeArchived: true } });

// Every emission decodes fresh objects, so equal rosters must compare structurally to keep the index.
// A roster outlives its connection, so Bot chats stay hidden while their environment reconnects.
const botListResultsAtom = Atom.make((get) => {
  const entries: Array<readonly [EnvironmentId, BotListResult]> = [];
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const result = AsyncResult.getOrElse(get(rosterAtom(environmentId)), () => null);
    if (result !== null) entries.push([environmentId, result]);
  }
  return entries;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-bots:list-results"));

// No Bots means none exist only once an environment has answered or its saved roster has loaded.
const botsRosterPendingAtom = Atom.make((get) => {
  const environmentIds = [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))];
  return (
    environmentIds.length > 0 &&
    environmentIds.every((environmentId) => AsyncResult.isInitial(get(rosterAtom(environmentId))))
  );
}).pipe(Atom.withLabel("mobile-bots:roster-pending"));

export const botsIndexAtom = Atom.make((get): BotsIndex => {
  const entries = get(botListResultsAtom);
  return entries.length === 0 ? EMPTY_BOTS_INDEX : indexBotsAcrossEnvironments(entries);
}).pipe(Atom.withLabel("mobile-bots:index"));

/** A chat belongs to the Bots tab exactly when it is a Bot's chat. */
export function isBotChat(chat: { readonly environmentId: string; readonly threadId: string }) {
  return appAtomRegistry.get(botsIndexAtom).botByThreadKey.has(
    scopedThreadKey({
      environmentId: EnvironmentId.make(chat.environmentId),
      threadId: ThreadId.make(chat.threadId),
    }),
  );
}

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

const NULL_ATOM = Atom.make(null).pipe(Atom.withLabel("mobile-bots:null"));

const botByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ScopedBotEntry | null => get(botsIndexAtom).botByThreadKey.get(threadKey) ?? null,
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`mobile-bots:by-thread:${threadKey}`)),
);

const supervisorByThreadKeyAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ScopedCodingThreadSupervisor | null =>
      get(botsIndexAtom).supervisorByCodingThreadKey.get(threadKey) ?? null,
  ).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`mobile-bots:supervisor:${threadKey}`)),
);

export function useBotsIndex(): BotsIndex {
  return useAtomValue(botsIndexAtom);
}

export function useBotsRosterPending(): boolean {
  return useAtomValue(botsRosterPendingAtom);
}

/** Keyed by `botKey`. */
export function useBotAttention(): Readonly<Record<string, BotAttention>> {
  return useAtomValue(botAttentionAtom);
}

export function useRunningCodingThreadKeys(): ReadonlySet<string> {
  return useAtomValue(runningCodingThreadKeysAtom);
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

/** Without a Bot, the library alone. */
export function useBotSkillLibrary(environmentId: EnvironmentId, botId?: BotId) {
  return useEnvironmentQuery(
    botsEnvironment.botSkillLibrary({
      environmentId,
      input: botId === undefined ? {} : { botId },
    }),
  );
}

/** Without a Bot, the peer tasks between every Bot. */
export function useBotTasks(environmentId: EnvironmentId, botId?: BotId) {
  return useEnvironmentQuery(
    botsEnvironment.botTasks({ environmentId, input: botId === undefined ? {} : { botId } }),
  );
}

const NO_ICON_RULES: BotIconRules = {};

/** Null until the environment answers, so an edit never replaces rules it has not seen. */
export function useBotIconRules(environmentId: EnvironmentId, botId: BotId): BotIconRules | null {
  const rules = useEnvironmentQuery(botsEnvironment.iconRulesOf(environmentId)).data;
  return rules === null ? null : (rules[botId] ?? NO_ICON_RULES);
}
