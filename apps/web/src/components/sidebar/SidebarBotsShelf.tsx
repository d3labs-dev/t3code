import type { BotShelfGroup } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useGT } from "gt-react";
import { Fragment, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { BotAvatar } from "../bots/BotAvatar";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { SidebarFolderDot } from "./SidebarProjectFolderHeader";
import { REVEAL_ROW_CLASS_NAME, SortableSidebarMarker } from "./SidebarListMarkers";

export interface SidebarBotShelfGroup extends BotShelfGroup<EnvironmentThreadShell> {
  readonly count: number;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly canShowLess: boolean;
}

const SHELF_ROW = "shelf:bots";

/**
 * Threads Bots started, one block per Bot. Closed, it lists only the open thread, like the
 * other shelves.
 */
export function SidebarBotsShelf(props: {
  className?: string;
  threads: readonly EnvironmentThreadShell[];
  expanded: boolean;
  onToggle: () => void;
  groups: readonly SidebarBotShelfGroup[];
  collapsedRows: readonly EnvironmentThreadShell[];
  onToggleGroup: (key: string) => void;
  onToggleGroupShowAll: (key: string) => void;
  renderRow: (thread: EnvironmentThreadShell, parentRow: string) => ReactNode;
}) {
  const gt = useGT();
  return (
    <SortableSidebarMarker
      marker="bots-header"
      data-testid="sidebar-bots-header"
      className={cn("relative", props.className)}
    >
      <div className="mx-0.5 h-8">
        <CollapsibleSectionHeader
          data-sidebar-row={SHELF_ROW}
          onClick={props.onToggle}
          expanded={props.expanded}
          data-testid="sidebar-bots-shelf-toggle"
          accessory={
            <span className="flex items-center gap-2">
              {props.expanded ? null : <SidebarFolderDot threads={props.threads} />}
              <span className="font-normal tabular-nums">{props.threads.length}</span>
            </span>
          }
        >
          {gt("Bots", { $context: "sidebar section" })}
        </CollapsibleSectionHeader>
      </div>
      <ul role="presentation" className="flex flex-col gap-px">
        {props.expanded
          ? props.groups.map((group) => {
              const groupRow = `bots:${group.key}`;
              const { bot } = group.botEntry;
              return (
                <Fragment key={group.key}>
                  <li className="mx-0.5 list-none">
                    <button
                      type="button"
                      data-sidebar-row={groupRow}
                      data-sidebar-parent={SHELF_ROW}
                      aria-expanded={!group.collapsed}
                      onClick={() => props.onToggleGroup(group.key)}
                      className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-2xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <ChevronRightIcon
                        aria-hidden
                        className={cn(
                          "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                          !group.collapsed && "rotate-90",
                        )}
                      />
                      <BotAvatar
                        icon={bot.icon}
                        color={bot.color}
                        owner={group.botEntry}
                        size="xs"
                      />
                      <span className="min-w-0 truncate">{bot.name}</span>
                      <span className="tabular-nums opacity-70">{group.count}</span>
                    </button>
                  </li>
                  {group.threads.map((thread) => props.renderRow(thread, groupRow))}
                  {group.hiddenCount > 0 || group.canShowLess ? (
                    <li className="list-none">
                      <button
                        type="button"
                        data-sidebar-row={`${groupRow}:more`}
                        data-sidebar-parent={groupRow}
                        onClick={() => props.onToggleGroupShowAll(group.key)}
                        className={REVEAL_ROW_CLASS_NAME}
                      >
                        <ChevronDownIcon
                          aria-hidden
                          className={cn("size-4 shrink-0", group.canShowLess && "rotate-180")}
                        />
                        {group.canShowLess
                          ? gt("Show less")
                          : gt(
                              "{count, plural, one {Show {count} more} other {Show {count} more}}",
                              { count: group.hiddenCount },
                            )}
                      </button>
                    </li>
                  ) : null}
                </Fragment>
              );
            })
          : props.collapsedRows.map((thread) => props.renderRow(thread, SHELF_ROW))}
      </ul>
    </SortableSidebarMarker>
  );
}
