import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type BotsIndex,
  type ScopedBotEntry,
  type ScopedCodingThreadSupervisor,
  createBotsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/bots";
import {
  EnvironmentId,
  ThreadId,
  type BotIconRules,
  type BotId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";

export const botsEnvironment = createBotsEnvironmentAtoms(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);

export const botsIndexAtom = botsEnvironment.indexAtom;

/** A chat belongs to the Bots tab exactly when it is a Bot's chat. */
export function isBotChat(chat: { readonly environmentId: string; readonly threadId: string }) {
  return appAtomRegistry.get(botsIndexAtom).botByThreadKey.has(
    scopedThreadKey({
      environmentId: EnvironmentId.make(chat.environmentId),
      threadId: ThreadId.make(chat.threadId),
    }),
  );
}

export function useBotsIndex(): BotsIndex {
  return useAtomValue(botsIndexAtom);
}

export function useBotsRosterPending(): boolean {
  return useAtomValue(botsEnvironment.rosterPendingAtom);
}

export function useBotForThread(ref: ScopedThreadRef | null): ScopedBotEntry | null {
  return useAtomValue(botsEnvironment.botForThreadAtom(ref));
}

export function useSupervisorForThread(
  ref: ScopedThreadRef | null,
): ScopedCodingThreadSupervisor | null {
  return useAtomValue(botsEnvironment.supervisorForThreadAtom(ref));
}

export function useBotDetail(environmentId: EnvironmentId, botId: BotId) {
  return useEnvironmentQuery(botsEnvironment.botDetail({ environmentId, input: { botId } }));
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
