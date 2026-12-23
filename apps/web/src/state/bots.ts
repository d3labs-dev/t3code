import { useAtomValue } from "@effect/atom-react";
import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import {
  type BotsIndex,
  type ScopedBotEntry,
  type ScopedCodingThreadSupervisor,
  createBotsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotIconRules, BotId } from "@t3tools/contracts/bot";
import type { BotContextRecord } from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  botContextRecord,
  collectComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentQuery } from "./query";

export const botsEnvironment = createBotsEnvironmentAtoms(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);

export const botsIndexAtom = botsEnvironment.indexAtom;

export function useBotsIndex(): BotsIndex {
  return useAtomValue(botsIndexAtom);
}

export function readBotsIndex(): BotsIndex {
  return appAtomRegistry.get(botsIndexAtom);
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

export function useResolvedBotIcon(owner: BotAvatarOwner | null): string | null {
  return useAtomValue(botsEnvironment.resolvedBotIconAtom(owner));
}

export function useBotForThread(ref: ScopedThreadRef | null): ScopedBotEntry | null {
  return useAtomValue(botsEnvironment.botForThreadAtom(ref));
}

export function useIsBotChat(ref: ScopedThreadRef | null): boolean | null {
  return useAtomValue(botsEnvironment.isBotChatAtom(ref));
}

export function useSupervisorForThread(
  ref: ScopedThreadRef | null,
): ScopedCodingThreadSupervisor | null {
  return useAtomValue(botsEnvironment.supervisorForThreadAtom(ref));
}

export function useBotDetail(environmentId: EnvironmentId, botId: BotId) {
  return useEnvironmentQuery(botsEnvironment.botDetail({ environmentId, input: { botId } }));
}

const NO_ICON_RULES: BotIconRules = {};

/** Null until the environment answers, so an editor never saves over rules it hasn't seen. */
export function useBotIconRules(environmentId: EnvironmentId, botId: BotId): BotIconRules | null {
  const rules = useEnvironmentQuery(botsEnvironment.iconRulesOf(environmentId)).data;
  return rules === null ? null : (rules[botId] ?? NO_ICON_RULES);
}

/** Without a Bot, the peer tasks between every Bot. */
export function useBotTasks(environmentId: EnvironmentId, botId?: BotId) {
  return useEnvironmentQuery(
    botsEnvironment.botTasks({ environmentId, input: botId === undefined ? {} : { botId } }),
  );
}
