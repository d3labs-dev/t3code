import { useAtomMount } from "@effect/atom-react";
import { appThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";

const visitTracker = createThreadVisitTracker({
  threadOpens: appThreadOpens,
  threadShellAtom: environmentThreadShells.threadShellAtom,
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
});

/** Marks what arrives in a Bot's chat as seen while it is on screen, so its row shows no dot. */
export function useBotChatVisits(threadRef: ScopedThreadRef, isBotChat: boolean): void {
  const focused = useIsFocused();
  const foreground = useAppForeground();
  useAtomMount(visitTracker(isBotChat && focused && foreground ? threadRef : null));
}
