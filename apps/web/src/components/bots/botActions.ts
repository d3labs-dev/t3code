import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedBotEntry } from "@t3tools/client-runtime/state/bots";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotArrangeInput, BotUpdateInput } from "@t3tools/contracts/bot";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { useEffect } from "react";

import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { botsEnvironment, readBotsIndex, useIsBotChat } from "../../state/bots";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../../threadRoutes";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { type BotsSidebarMode, useBotsUiStore } from "./botsUiStore";
import { switchSidebarMode } from "./sidebarMode.logic";

const NO_PERMISSION_ATOM = Atom.make(false).pipe(Atom.withLabel("web-bots:no-permission"));

/** New Bots land on the primary environment while it's connected, else the first connected one. */
export function useDefaultBotEnvironmentId(): EnvironmentId | null {
  const connectedIds = useConnectedEnvironmentIds();
  const primaryId = usePrimaryEnvironmentId();
  return primaryId !== null && connectedIds.includes(primaryId)
    ? primaryId
    : (connectedIds[0] ?? null);
}

export function useCanCreateBot(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_PERMISSION_ATOM
      : botsEnvironment.createBot.permissionAtom(environmentId),
  );
}

export function useCanArrangeBots(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_PERMISSION_ATOM
      : botsEnvironment.arrangeBots.permissionAtom(environmentId),
  );
}

export function useArrangeBots() {
  const arrangeBots = useAtomCommand(botsEnvironment.arrangeBots, {
    label: "bot arrange",
    reportFailure: false,
  });
  return async (
    environmentId: EnvironmentId,
    input: BotArrangeInput,
    failureTitle: string,
  ): Promise<boolean> => {
    const result = await arrangeBots({ environmentId, input });
    reportBotFailure(failureTitle, result);
    return result._tag === "Success";
  };
}

export function reportBotFailure(title: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : String(error),
    }),
  );
}

/** Every switch between Bots and Threads goes through here; `chat` opens instead of the last page. */
export function useSwitchSidebarMode() {
  const router = useRouter();
  return (to: BotsSidebarMode, chat?: ScopedThreadRef) => {
    const bots = readBotsIndex();
    const here = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
    const step = switchSidebarMode(
      useBotsUiStore.getState(),
      {
        href: router.state.location.href,
        botChat: here !== null && bots.botByThreadKey.has(scopedThreadKey(here)) ? here : null,
      },
      to,
      bots,
    );
    const destination = chat ?? step.destination;
    useBotsUiStore.setState(
      to === "bots" && destination !== null && typeof destination !== "string"
        ? { ...step.state, lastBotChat: destination }
        : step.state,
    );
    if (typeof destination === "string") {
      void router.navigate({ href: destination });
    } else if (destination !== null) {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(destination),
      });
    }
  };
}

/** A thread opened by any path, such as a link, notification or search, shows the view that holds it. */
export function useSidebarModeFollowsRoute() {
  const routeThread = useThreadRouteRef();
  const routeThreadKey = routeThread === null ? null : scopedThreadKey(routeThread);
  const lastBotChatKey = useBotsUiStore((state) =>
    state.lastBotChat === null ? null : scopedThreadKey(state.lastBotChat),
  );
  const rosterHasBotChat = useIsBotChat(routeThread);
  // A Bot just created opens before the roster lists it; the chat Bots opened is a Bot chat.
  const isBotChat =
    routeThreadKey !== null && routeThreadKey === lastBotChatKey ? true : rosterHasBotChat;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- files the router's opened thread under its view once per thread, so a manual switch on that page sticks
  useEffect(() => {
    if (routeThreadKey === null || isBotChat === null) return;
    useBotsUiStore.setState({ sidebarMode: isBotChat ? "bots" : "threads" });
  }, [routeThreadKey, isBotChat]);
}

/** Bot threads live in Bots mode, coding threads in Threads mode; opening one moves the sidebar. */
export function useOpenThreadInMode() {
  const switchSidebarMode = useSwitchSidebarMode();
  return (mode: BotsSidebarMode, environmentId: EnvironmentId, threadId: ThreadId) =>
    switchSidebarMode(mode, scopeThreadRef(environmentId, threadId));
}

export function useUpdateBot() {
  const m = useMessages();
  const updateBot = useAtomCommand(botsEnvironment.updateBot, {
    label: "bot update",
    reportFailure: false,
  });
  return async (
    environmentId: EnvironmentId,
    input: BotUpdateInput,
    failureTitle = m(msg("Could not update Bot")),
  ): Promise<boolean> => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return false;
    const result = await updateBot({ environmentId, input });
    reportBotFailure(failureTitle, result);
    return result._tag === "Success";
  };
}

export function useToggleBotMuted() {
  const m = useMessages();
  const update = useUpdateBot();
  return ({ environmentId, bot }: ScopedBotEntry) =>
    update(
      environmentId,
      { botId: bot.id, muted: !bot.muted },
      bot.muted ? m(msg("Could not unmute Bot")) : m(msg("Could not mute Bot")),
    );
}
