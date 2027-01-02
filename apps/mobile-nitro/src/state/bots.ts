import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  askingBot,
  createBotsEnvironmentAtoms,
  type ScopedBotEntry,
  withoutBotsModeThreads,
} from "@t3tools/client-runtime/state/bots";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentCatalog } from "./environments.ts";
import { appAtomRegistry } from "./registry.ts";

export const botsEnvironment = createBotsEnvironmentAtoms(
  connectionAtomRuntime,
  environmentCatalog.catalogValueAtom,
);

export const botChatsAtom = Atom.make((get) =>
  get(botsEnvironment.indexAtom).bots.map(({ environmentId, bot }) => ({
    environmentId,
    threadId: bot.threadId,
  })),
).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("nitro:bot-chats"));

export const withoutBotChats = (threads: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>) =>
  Atom.make((get) => withoutBotsModeThreads(get(threads), get(botsEnvironment.indexAtom))).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("nitro:threads-without-bot-chats"),
  );

export function isBotChat(ref: ScopedThreadRef): boolean {
  return appAtomRegistry.get(botsEnvironment.indexAtom).botByThreadKey.has(scopedThreadKey(ref));
}

export function useBotForThread(ref: ScopedThreadRef | null): ScopedBotEntry | null {
  return useAtomValue(botsEnvironment.botForThreadAtom(ref));
}

type RunningCaptain = Pick<EnvironmentThreadShell, "environmentId" | "id"> | null;

const runningCaptainRef = (captain: RunningCaptain): ScopedThreadRef | null =>
  captain === null ? null : scopeThreadRef(captain.environmentId, captain.id);

/** The Bot behind a thread's cards and questions: its own, or the one whose chat runs it. */
export function useAskingBot(
  ref: ScopedThreadRef,
  runningCaptain: RunningCaptain,
): ScopedBotEntry | null {
  return useAtomValue(botsEnvironment.indexAtom, (index) =>
    askingBot(index, ref, runningCaptainRef(runningCaptain)),
  );
}

/** Its name alone, which holds while any Bot's status changes. */
export function useAskingBotName(
  ref: ScopedThreadRef,
  runningCaptain: RunningCaptain,
): string | undefined {
  return useAtomValue(
    botsEnvironment.indexAtom,
    (index) => askingBot(index, ref, runningCaptainRef(runningCaptain))?.bot.name,
  );
}

const ROSTER_WAIT_MS = 2_000;

/** Runs `then` once the environment has said which chats are Bots', failed to, or took too long. */
export function whenBotsKnown(environmentId: EnvironmentId, then: () => void): void {
  const roster = botsEnvironment.botsLive({ environmentId, input: { includeArchived: true } });
  const finish = () => {
    clearTimeout(timer);
    unsubscribe();
    then();
  };
  const timer = setTimeout(finish, ROSTER_WAIT_MS);
  const unsubscribe = appAtomRegistry.subscribe(roster, (result) => {
    if (!AsyncResult.isInitial(result)) finish();
  });
  if (!AsyncResult.isInitial(appAtomRegistry.get(roster))) finish();
}
