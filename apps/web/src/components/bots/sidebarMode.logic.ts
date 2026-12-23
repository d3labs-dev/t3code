import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type BotsIndex, groupBotsForSidebar } from "@t3tools/client-runtime/state/bots";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { BotsSidebarMode, BotsUiState } from "./botsUiStore";

type SidebarModeState = Pick<BotsUiState, "sidebarMode" | "lastBotChat" | "lastThreadsHref">;

/** The page on screen when you switch, with its ref when it is a Bot's chat. */
export interface ShownPage {
  readonly href: string;
  readonly botChat: ScopedThreadRef | null;
}

/** Where the main pane goes: a Bot chat, a Threads href, or nowhere. */
export type SidebarModeDestination = ScopedThreadRef | string | null;

/**
 * Files the page on screen under the view it belongs to, then opens what `to` last showed. Bots
 * falls back to the top Bot of its list, Threads to home.
 */
export function switchSidebarMode(
  state: SidebarModeState,
  shown: ShownPage,
  to: BotsSidebarMode,
  bots: Pick<BotsIndex, "bots" | "botByThreadKey" | "groups">,
): { readonly state: SidebarModeState; readonly destination: SidebarModeDestination } {
  const lastBotChat = shown.botChat ?? state.lastBotChat;
  const lastThreadsHref = shown.botChat === null ? shown.href : state.lastThreadsHref;
  const next = { sidebarMode: to, lastBotChat, lastThreadsHref };
  if (to === "threads") return { state: next, destination: lastThreadsHref ?? "/" };
  if (lastBotChat !== null && bots.botByThreadKey.has(scopedThreadKey(lastBotChat))) {
    return { state: next, destination: lastBotChat };
  }
  const { primary, groups } = groupBotsForSidebar(bots.bots, {}, bots.groups);
  const top = primary ?? groups[0]?.bots[0];
  return {
    state: next,
    destination: top === undefined ? null : scopeThreadRef(top.environmentId, top.bot.threadId),
  };
}
