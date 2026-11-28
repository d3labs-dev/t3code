import type { BotsIndex } from "@t3tools/client-runtime/state/bots";
import type { ScopedThreadRef } from "@t3tools/contracts";

import type { BotsSidebarMode, BotsUiState } from "./botsUiStore";

type SidebarModeState = Pick<BotsUiState, "sidebarMode" | "lastBotChat" | "lastThreadsHref">;

/** The page on screen when you switch, with its ref when it is a Bot's chat. */
export interface ShownPage {
  readonly href: string;
  readonly botChat: ScopedThreadRef | null;
}

/** Where the main pane goes: a Bot chat, a Threads href, or nowhere. */
export type SidebarModeDestination = ScopedThreadRef | string | null;

export function switchSidebarMode(
  state: SidebarModeState,
  _shown: ShownPage,
  to: BotsSidebarMode,
  _bots: Pick<BotsIndex, "bots" | "botByThreadKey">,
): { readonly state: SidebarModeState; readonly destination: SidebarModeDestination } {
  return { state: { ...state, sidebarMode: to }, destination: null };
}
