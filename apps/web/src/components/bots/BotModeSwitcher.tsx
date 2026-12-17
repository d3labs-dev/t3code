import { codingThreadWork, isActiveWork } from "@t3tools/client-runtime/state/bots";
import { msg, useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { useRunningCodingThreadKeys } from "../../state/botActivity";
import { useBotsIndex } from "../../state/bots";
import { useSwitchSidebarMode } from "./botActions";
import { type BotsSidebarMode, useBotsUiStore } from "./botsUiStore";

const MODES = [
  { id: "bots", label: msg("Bots") },
  { id: "threads", label: msg("Threads") },
] as const satisfies ReadonlyArray<{ id: BotsSidebarMode; label: string }>;

function useActiveBotWork(): number {
  const index = useBotsIndex();
  const running = useRunningCodingThreadKeys();
  let busy = 0;
  for (const { bot, status } of index.bots) {
    if (bot.archivedAt === null && (status === "working" || status === "waiting")) busy++;
  }
  for (const links of index.codingThreadsByBotKey.values()) {
    busy += codingThreadWork(links, running).filter(isActiveWork).length;
  }
  return busy;
}

export function BotModeSwitcher() {
  const gt = useGT();
  const resolve = useMessages();
  const mode = useBotsUiStore((state) => state.sidebarMode);
  const switchMode = useSwitchSidebarMode();
  const activeWork = useActiveBotWork();
  return (
    <div
      role="tablist"
      aria-label={gt`Sidebar mode`}
      className="flex h-8 min-w-0 items-center gap-0.5 rounded-lg border border-sidebar-border/60 bg-sidebar-control-surface/45 p-0.5"
    >
      {MODES.map((option) => {
        const selected = mode === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => switchMode(option.id)}
            className={cn(
              "flex h-full min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
              selected
                ? "bg-sidebar-row-active text-sidebar-foreground shadow-xs ring-1 ring-inset ring-sidebar-border/80"
                : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            )}
          >
            <span className="truncate">{resolve(option.label)}</span>
            {option.id === "bots" && activeWork > 0 ? (
              <span
                className="inline-flex h-4 shrink-0 items-center gap-1 rounded-full bg-info/15 px-1.5 text-2xs font-semibold tabular-nums text-info-foreground"
                aria-label={gt`${{ count: activeWork }} active`}
              >
                <span className="size-1.5 rounded-full bg-info" aria-hidden />
                {activeWork}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
