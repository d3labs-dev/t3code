import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  type BotSidebarGroup,
  type BotsIndex,
  type ScopedBotEntry,
  attentionOf,
  botKey,
  botWaitingLabel,
  groupBotsForSidebar,
} from "@t3tools/client-runtime/state/bots";
import type { ContextMenuSource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  type DragStartEvent,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  type SortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveRestoreIcon,
  BellIcon,
  BellOffIcon,
  ChevronRightIcon,
  ListTreeIcon,
  PlusIcon,
  Settings2Icon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { readLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import { useBotAttention } from "../../state/botActivity";
import { botsEnvironment, useBotsIndex } from "../../state/bots";
import { SIDEBAR_AUTO_SCROLL, SIDEBAR_DRAG_DISTANCE } from "../Sidebar";
import {
  createSidebarCollisionDetection,
  restrictCarriedRowsToScrollContent,
} from "../Sidebar.drag";
import {
  type SidebarListItem,
  animateSidebarLayoutChanges,
  resolveSidebarDropTarget,
  sidebarListItemId,
} from "../Sidebar.logic";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { SidebarContent, SidebarGroup } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BOT_STATUS_LABEL, BotAvatar } from "./BotAvatar";
import { openThreadGroupDialog } from "../ThreadGroupDialog";
import {
  useArrangeBots,
  useCanArrangeBots,
  useCanCreateBot,
  useDefaultBotEnvironmentId,
  useOpenThreadInMode,
  useToggleBotMuted,
  useUpdateBot,
} from "./botActions";
import { BotModeSwitcher } from "./BotModeSwitcher";
import { useBotsUiStore } from "./botsUiStore";
import { isElectron } from "~/env";

const UNGROUPED_KEY = "ungrouped";

const groupKey = (name: string | null) => (name === null ? UNGROUPED_KEY : `group:${name}`);

// useSensor and DndContext memoize on identity, so these live outside render.
const DRAG_SENSOR_OPTIONS = {
  distance: SIDEBAR_DRAG_DISTANCE,
  onAttach: () => {},
  onFinish: () => {},
  commitReleasePosition: true,
};
const DRAG_MODIFIERS = [restrictToVerticalAxis, restrictToFirstScrollableAncestor];

/** One flat sortable list: a group's heading, then its Bots, so a drop's group is the heading above. */
type GroupListItem =
  | { readonly kind: "heading"; readonly id: string; readonly group: BotSidebarGroup }
  | { readonly kind: "bot"; readonly id: string; readonly entry: ScopedBotEntry };

const ROW_CLASS =
  "flex w-full min-w-0 cursor-pointer items-center text-left outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[active=true]:bg-sidebar-row-selected motion-reduce:transition-none";

function isSameThread(left: ScopedThreadRef | null, right: ScopedThreadRef): boolean {
  return left?.environmentId === right.environmentId && left.threadId === right.threadId;
}

export function BotsSidebar() {
  return (
    <>
      <SidebarContent fixedHeader={<BotsSidebarHeader />}>
        <BotsSidebarBody />
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
    </>
  );
}

function BotsSidebarHeader() {
  return (
    <SidebarGroup className="z-[1]">
      <BotModeSwitcher />
    </SidebarGroup>
  );
}

function BotsSidebarBody() {
  const gt = useGT();
  const index = useBotsIndex();
  const attention = useBotAttention();
  const openNewBotDialog = useBotsUiStore((state) => state.openNewBotDialog);
  const defaultEnvironmentId = useDefaultBotEnvironmentId();
  const canCreate = useCanCreateBot(defaultEnvironmentId);
  const canAddGroup = useCanArrangeBots(defaultEnvironmentId);
  const arrange = useArrangeBots();
  const activeBots = index.bots.filter(({ bot }) => bot.archivedAt === null);
  const archivedBots = index.bots.filter(({ bot }) => bot.archivedAt !== null);
  const archivedSection =
    archivedBots.length > 0 ? <ArchivedBotsSection bots={archivedBots} /> : null;
  if (activeBots.length === 0) {
    return (
      <SidebarGroup>
        <div className="flex min-w-0 flex-col gap-3">
          <BotsEmptyState canCreate={canCreate} onCreate={openNewBotDialog} />
          {archivedSection}
        </div>
      </SidebarGroup>
    );
  }
  const { waiting, primary, groups } = groupBotsForSidebar(activeBots, attention, index.groups);
  const showGroupHeaders = groups.some((group) => group.name !== null);
  const renameGroup = (from: string) =>
    openThreadGroupDialog({
      kind: "name",
      title: gt`Rename group`,
      name: from,
      save: gt`Save`,
      onSave: (to) => {
        const { collapsedGroups, toggleGroupCollapsed } = useBotsUiStore.getState();
        if (collapsedGroups[groupKey(from)] === true && collapsedGroups[groupKey(to)] !== true) {
          toggleGroupCollapsed(groupKey(from));
          toggleGroupCollapsed(groupKey(to));
        }
        return Promise.all(
          environmentsWithGroup(index, from).map((environmentId) =>
            arrange(environmentId, { _tag: "renameGroup", from, to }, gt`Could not update group`),
          ),
        );
      },
    });
  const addGroup = (environmentId: EnvironmentId) =>
    openThreadGroupDialog({
      kind: "name",
      title: gt`New group`,
      name: "",
      save: gt`Create group`,
      onSave: (name) =>
        arrange(environmentId, { _tag: "addGroup", name }, gt`Could not update group`),
    });
  return (
    <SidebarGroup>
      <div className="flex min-w-0 flex-col gap-3">
        {waiting.length > 0 ? (
          <section className="flex min-w-0 flex-col gap-0.5">
            <h3 className="flex h-6 items-center px-1.5 text-2xs font-medium text-sidebar-muted-foreground">
              <T>Waiting on you</T>
            </h3>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {waiting.map((entry) => (
                <li key={botKey(entry.environmentId, entry.bot.id)}>
                  <BotEntry entry={entry} featured={false} />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {primary ? <BotEntry entry={primary} featured /> : null}
        <BotGroupList
          index={index}
          groups={groups}
          showHeadings={showGroupHeaders}
          onRename={renameGroup}
        />
        <div className="flex min-w-0 gap-1">
          <Button
            size="sm"
            variant="ghost-muted"
            className="min-w-0 flex-1 justify-start"
            disabled={!canCreate}
            onClick={openNewBotDialog}
          >
            <PlusIcon aria-hidden />
            <T>New Bot</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={!canAddGroup}
            onClick={() => defaultEnvironmentId !== null && addGroup(defaultEnvironmentId)}
          >
            <ListTreeIcon aria-hidden />
            <T>New group</T>
          </Button>
        </div>
        {archivedSection}
      </div>
    </SidebarGroup>
  );
}

/** Renaming or removing a group covers every environment whose Bots or sidebar name it. */
function environmentsWithGroup(index: BotsIndex, name: string): ReadonlyArray<EnvironmentId> {
  return [
    ...new Set([
      ...index.bots.flatMap(({ environmentId, bot }) =>
        bot.groupName === name ? [environmentId] : [],
      ),
      ...index.groups.flatMap((group) => (group.name === name ? [group.environmentId] : [])),
    ]),
  ];
}

function ArchivedBotsSection(props: { readonly bots: ReadonlyArray<ScopedBotEntry> }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className="flex h-6 w-full min-w-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
          aria-hidden
        />
        <span className="min-w-0 truncate">
          <T>Archived</T>
        </span>
        <span className="tabular-nums opacity-70">{props.bots.length}</span>
      </button>
      {expanded ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {props.bots.map((entry) => (
            <li key={botKey(entry.environmentId, entry.bot.id)}>
              <ArchivedBotRow entry={entry} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ArchivedBotRow({ entry }: { readonly entry: ScopedBotEntry }) {
  const gt = useGT();
  const { bot, environmentId } = entry;
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const update = useUpdateBot();
  const openThread = useOpenThreadInMode();
  const routeRef = useThreadRouteRef();
  const [restoring, setRestoring] = useState(false);
  const restore = async () => {
    setRestoring(true);
    await update(environmentId, { botId: bot.id, archived: false }, gt`Could not restore Bot`);
    setRestoring(false);
  };
  return (
    <div className="flex min-w-0 items-center gap-1">
      <button
        type="button"
        data-active={isSameThread(routeRef, scopeThreadRef(environmentId, bot.threadId))}
        onClick={() => openThread("bots", environmentId, bot.threadId)}
        className={cn(ROW_CLASS, "h-7 min-w-0 flex-1 gap-2 rounded-md px-2")}
      >
        <BotAvatar icon={bot.icon} color={bot.color} owner={entry} size="sm" muted />
        <span className="min-w-0 flex-1 truncate text-xs text-sidebar-muted-foreground">
          {bot.name}
        </span>
      </button>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-label={gt`Restore ${{ name: bot.name }}`}
        disabled={!canUpdate || restoring}
        onClick={() => void restore()}
      >
        <ArchiveRestoreIcon aria-hidden />
        <T>Restore</T>
      </Button>
    </div>
  );
}

function BotsEmptyState(props: { readonly canCreate: boolean; readonly onCreate: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-sidebar-border/60 bg-sidebar-control-surface/35 px-4 py-6 text-center">
      <div className="flex items-end gap-1.5" aria-hidden>
        <BotAvatar icon="droplet" color="#d6629f" size="md" />
        <BotAvatar icon="squircle" color="theme" size="lg" />
        <BotAvatar icon="cat" color="#e68940" size="md" />
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium text-sidebar-foreground">
          <T>Meet your Bots</T>
        </p>
        <p className="text-xs text-sidebar-muted-foreground">
          <T>
            Bots are agents with a soul, a memory and their own folder. They take on work, start
            coding threads and keep watch while those run.
          </T>
        </p>
      </div>
      <Button size="sm" disabled={!props.canCreate} onClick={props.onCreate}>
        <PlusIcon aria-hidden />
        <T>Create your first Bot</T>
      </Button>
    </div>
  );
}

function BotGroupList(props: {
  readonly index: BotsIndex;
  readonly groups: ReadonlyArray<BotSidebarGroup>;
  readonly showHeadings: boolean;
  readonly onRename: (name: string) => void;
}) {
  const gt = useGT();
  const { index, showHeadings } = props;
  const collapsedGroups = useBotsUiStore((state) => state.collapsedGroups);
  const arrange = useArrangeBots();
  const sensors = useSensors(useSensor(SidebarPointerSensor, DRAG_SENSOR_OPTIONS));
  // A drop shows its order until the roster it was made against changes, so nothing snaps back.
  const [dropped, setDropped] = useState<{
    readonly index: BotsIndex;
    readonly order: ReadonlyArray<string>;
  } | null>(null);
  const items: ReadonlyArray<GroupListItem> = props.groups.flatMap((group) => {
    const id = groupKey(group.name);
    const bots: ReadonlyArray<GroupListItem> =
      showHeadings && collapsedGroups[id] === true
        ? []
        : group.bots.map((entry) => ({
            kind: "bot",
            id: botKey(entry.environmentId, entry.bot.id),
            entry,
          }));
    return showHeadings ? [{ kind: "heading", id, group }, ...bots] : bots;
  });
  const itemById = new Map(items.map((item) => [item.id, item]));
  // A group expanded mid-drop lists rows the drop never saw, so its order no longer applies.
  const shown =
    dropped?.index === index && dropped.order.length === items.length
      ? dropped.order.flatMap((id) => itemById.get(id) ?? [])
      : items;

  const listItems = shown.map((item): SidebarListItem => {
    if (item.kind === "heading")
      return { kind: "group", key: item.id, section: "pinned", group: item.id };
    const group = groupKey(item.entry.bot.groupName);
    return showHeadings
      ? { kind: "thread", key: item.id, section: "pinned", group }
      : { kind: "thread", key: item.id, section: "pinned" };
  });
  const [draggedGroup, setDraggedGroup] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const carriedRef = useRef<{ height: number; contentHeight: number } | null>(null);
  // Ungrouped lists last, so a group never drops among its rows.
  const headingCollision = createSidebarCollisionDetection(
    (id) => {
      const item = itemById.get(id);
      if (item === undefined) return false;
      return (item.kind === "heading" ? item.group.name : item.entry.bot.groupName) !== null;
    },
    { items: listItems },
  );
  const collisionDetection: CollisionDetection = (args) =>
    draggedGroup === null ? closestCenter(args) : headingCollision(args);

  const ungroup = (name: string) =>
    Promise.all(
      environmentsWithGroup(index, name).map((environmentId) =>
        arrange(environmentId, { _tag: "removeGroup", name }, gt`Could not update group`),
      ),
    );

  const moveBot = (moved: Extract<GroupListItem, { kind: "bot" }>, overId: string) => {
    const target = resolveSidebarDropTarget(listItems, moved.id, overId);
    if (target === null || target.stays) return;
    const order = target.rows;
    const heading = target.group === null ? undefined : itemById.get(target.group);
    const { environmentId, bot } = moved.entry;
    // The server orders one environment's Bots, so the anchor is the next one from the same environment.
    const before = order.slice(order.indexOf(moved.id) + 1).flatMap((id) => {
      const item = itemById.get(id);
      return item?.kind === "bot" && item.entry.environmentId === environmentId ? [item] : [];
    })[0];
    const groupName = heading?.kind === "heading" ? heading.group.name : null;
    const drop = { index, order };
    setDropped(drop);
    void arrange(
      environmentId,
      {
        _tag: "moveBot",
        botId: bot.id,
        groupName,
        beforeBotId:
          before !== undefined && before.entry.bot.groupName === groupName
            ? before.entry.bot.id
            : null,
      },
      gt`Could not move Bot`,
    ).then((saved) => {
      if (!saved) setDropped((current) => (current === drop ? null : current));
    });
  };

  const moveGroup = (name: string, movedId: string, overId: string) => {
    const target = resolveSidebarDropTarget(listItems, movedId, overId);
    if (target === null || target.stays) return;
    const order = target.rows;
    const headings = order.flatMap((id) => {
      const item = itemById.get(id);
      return item?.kind === "heading" && item.group.name !== null ? [item.group.name] : [];
    });
    const namesAfter = headings.slice(headings.indexOf(name) + 1);
    // Each environment orders its own groups, and the sidebar merges them in environment order.
    const listings = new Map<EnvironmentId, Array<string>>();
    for (const listed of index.groups) {
      listings.set(listed.environmentId, [
        ...(listings.get(listed.environmentId) ?? []),
        listed.name,
      ]);
    }
    const moves = [...listings].flatMap(([environmentId, listing]) => {
      if (!listing.includes(name)) return [];
      const beforeName = namesAfter.find((after) => listing.includes(after)) ?? null;
      const next = listing.filter((listed) => listed !== name);
      const at = beforeName === null ? -1 : next.indexOf(beforeName);
      next.splice(at === -1 ? next.length : at, 0, name);
      listings.set(environmentId, next);
      return [{ environmentId, beforeName }];
    });
    // A drop the merged lists cannot show would snap back once saved, so it is refused.
    const merged = [...new Set([...listings.values()].flat())];
    if (merged.join("\n") !== headings.filter((heading) => merged.includes(heading)).join("\n"))
      return;
    const drop = { index, order };
    setDropped(drop);
    void Promise.all(
      moves.map(({ environmentId, beforeName }) =>
        arrange(environmentId, { _tag: "moveGroup", name, beforeName }, gt`Could not update group`),
      ),
    ).then((saved) => {
      if (!saved.every(Boolean)) setDropped((current) => (current === drop ? null : current));
    });
  };

  const startDrag = ({ active }: DragStartEvent) => {
    const id = String(active.id);
    const at = shown.findIndex((item) => item.id === id);
    if (shown[at]?.kind !== "heading") return;
    setDraggedGroup(id);
    let carriedCount = 0;
    while (shown[at + carriedCount + 1]?.kind === "bot") carriedCount += 1;
    const heading = listRef.current?.children[at];
    const last = listRef.current?.children[at + carriedCount];
    const scroller = scrollParent(listRef.current);
    carriedRef.current =
      heading && last && scroller
        ? {
            height: last.getBoundingClientRect().bottom - heading.getBoundingClientRect().bottom,
            contentHeight: scroller.scrollHeight,
          }
        : null;
  };

  const drop = ({ active, over, collisions }: DragEndEvent) => {
    setDraggedGroup(null);
    const moved = itemById.get(String(active.id));
    // dnd-kit publishes `over` in an effect, one commit behind the measured collisions.
    const overId = collisions?.[0]?.id ?? over?.id;
    if (moved === undefined || overId === undefined) return;
    if (moved.kind === "bot") moveBot(moved, String(overId));
    else if (moved.group.name !== null) moveGroup(moved.group.name, moved.id, String(overId));
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      modifiers={[
        ...DRAG_MODIFIERS,
        // Last: keeping the heading on screen must not push its Bots past the content end.
        (args) => restrictCarriedRowsToScrollContent(args, carriedRef.current),
      ]}
      autoScroll={SIDEBAR_AUTO_SCROLL}
      onDragStart={startDrag}
      onDragCancel={() => setDraggedGroup(null)}
      onDragEnd={drop}
    >
      <SortableContext
        items={shown.map(({ id }) => id)}
        strategy={
          draggedGroup === null
            ? verticalListSortingStrategy
            : createGroupSortingStrategy(listItems)
        }
      >
        <ul ref={listRef} className="m-0 flex list-none flex-col gap-0.5 p-0">
          {shown.map((item) =>
            item.kind === "heading" ? (
              <BotGroupHeading
                key={item.id}
                id={item.id}
                group={item.group}
                collapsed={collapsedGroups[item.id] === true}
                environmentId={
                  item.group.name === null
                    ? null
                    : (environmentsWithGroup(index, item.group.name)[0] ?? null)
                }
                onRename={props.onRename}
                onUngroup={(name) => void ungroup(name)}
              />
            ) : (
              <SortableBotRow
                key={item.id}
                id={item.id}
                entry={item.entry}
                followsGroupDrag={draggedGroup === groupKey(item.entry.bot.groupName)}
              />
            ),
          )}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

function scrollParent(node: Element | null): Element | null {
  for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * Lays a group drag out as the drop would leave it. The dragged heading follows the pointer and
 * its Bots follow the heading, so only the rows it passes need an offset.
 */
function createGroupSortingStrategy(items: ReadonlyArray<SidebarListItem>): SortingStrategy {
  const indices = new Map(items.map((item, index) => [sidebarListItemId(item), index]));
  let previous: Parameters<SortingStrategy>[0] | undefined;
  let offsets: ReadonlyArray<number> = [];
  const project = ({ rects, activeIndex, overIndex }: Parameters<SortingStrategy>[0]) => {
    const active = items[activeIndex];
    const over = items[overIndex];
    const [first, second] = rects;
    if (active === undefined || over === undefined || first === undefined) return [];
    const target = resolveSidebarDropTarget(
      items,
      sidebarListItemId(active),
      sidebarListItemId(over),
    );
    if (target === null) return [];
    const gap = second === undefined ? 0 : second.top - first.bottom;
    const next = items.map(() => 0);
    let top = first.top;
    for (const id of target.rows) {
      const index = indices.get(id);
      const rect = index === undefined ? undefined : rects[index];
      if (index === undefined || rect === undefined) continue;
      next[index] = top - rect.top;
      top += rect.height + gap;
    }
    return next;
  };
  return (args) => {
    if (
      previous?.rects !== args.rects ||
      previous.activeIndex !== args.activeIndex ||
      previous.overIndex !== args.overIndex
    ) {
      previous = args;
      offsets = project(args);
    }
    return { x: 0, y: offsets[args.index] ?? 0, scaleX: 1, scaleY: 1 };
  };
}

/** Bots drop around it; a named group's heading drags its Bots along. Ungrouped stays last. */
function BotGroupHeading(props: {
  readonly id: string;
  readonly group: BotSidebarGroup;
  readonly collapsed: boolean;
  /** Where the menu's permission is read; null for Ungrouped, which has no menu. */
  readonly environmentId: EnvironmentId | null;
  readonly onRename: (name: string) => void;
  readonly onUngroup: (name: string) => void;
}) {
  const gt = useGT();
  const { id, group } = props;
  const { name } = group;
  const toggleGroupCollapsed = useBotsUiStore((state) => state.toggleGroupCollapsed);
  const canEdit = useCanArrangeBots(props.environmentId);
  const { listeners, node, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled:
      name !== null && canEdit ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const offset = isDragging ? (transform?.y ?? 0) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the lifted heading's offset to its Bots' rows, so they move in the same frame
  useLayoutEffect(() => {
    const list = node.current?.parentElement;
    if (offset === null) list?.style.removeProperty(SIDEBAR_GROUP_DRAG_OFFSET);
    else list?.style.setProperty(SIDEBAR_GROUP_DRAG_OFFSET, `${offset}px`);
  }, [node, offset]);
  const showMenu = async (position: { x: number; y: number }, source: ContextMenuSource) => {
    const api = readLocalApi();
    if (name === null || !canEdit || !api) return;
    const clicked = await settlePromise(() =>
      api.contextMenu.show(
        [
          { id: "rename", label: gt`Rename group` },
          { id: "ungroup", label: gt`Ungroup Bots` },
        ],
        position,
        source,
      ),
    );
    if (clicked._tag === "Failure") return;
    if (clicked.value === "rename") props.onRename(name);
    if (clicked.value === "ungroup") props.onUngroup(name);
  };
  return (
    <li
      ref={setNodeRef}
      className={cn(
        "relative h-8 list-none px-0.5",
        isDragging && "z-20 rounded-md bg-sidebar shadow-lg",
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      // React bubbles events from the portaled menu here; only the heading's own DOM counts.
      onPointerDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) listeners?.onPointerDown?.(event);
      }}
    >
      <CollapsibleSectionHeader
        expanded={!props.collapsed}
        onClick={() => toggleGroupCollapsed(id)}
        onContextMenu={(event) => {
          event.preventDefault();
          void showMenu({ x: event.clientX, y: event.clientY }, contextMenuSourceOf(event));
        }}
        // The header hides its rule only when given an accessory; Bot groups show no rule.
        accessory={<></>}
      >
        {name ?? gt`Ungrouped`}
      </CollapsibleSectionHeader>
    </li>
  );
}

function SortableBotRow(props: {
  readonly id: string;
  readonly entry: ScopedBotEntry;
  readonly followsGroupDrag: boolean;
}) {
  const canArrange = useCanArrangeBots(props.entry.environmentId);
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: canArrange ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      className={cn(
        isDragging && "relative z-20 rounded-lg bg-sidebar shadow-lg",
        // Covers the list gap above, so the heading's shadow shows no seam over its Bots.
        props.followsGroupDrag &&
          "relative z-20 bg-sidebar before:absolute before:inset-x-0 before:bottom-full before:h-0.5 before:bg-sidebar",
      )}
      style={
        props.followsGroupDrag
          ? { transform: `translate3d(0, var(${SIDEBAR_GROUP_DRAG_OFFSET}, 0px), 0)` }
          : { transform: CSS.Translate.toString(transform), transition }
      }
      // React bubbles events from portaled tooltips here; only the row's own DOM starts a drag.
      onPointerDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) listeners?.onPointerDown?.(event);
      }}
    >
      <BotEntry entry={props.entry} featured={false} />
    </li>
  );
}

function BotEntry(props: { readonly entry: ScopedBotEntry; readonly featured: boolean }) {
  const gt = useGT();
  const resolve = useMessages();
  const { entry, featured } = props;
  const { bot, status, environmentId } = entry;
  const attention = attentionOf(useBotAttention(), entry);
  const openBotSettings = useBotsUiStore((state) => state.openBotSettings);
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const toggleMuted = useToggleBotMuted();
  const openThread = useOpenThreadInMode();
  const routeRef = useThreadRouteRef();
  const active = isSameThread(routeRef, scopeThreadRef(environmentId, bot.threadId));
  const role = bot.role.trim();
  const subtitle =
    attention.kind === "waiting"
      ? botWaitingLabel(attention.waitingFor, resolve)
      : status === "idle"
        ? role || null
        : role
          ? `${resolve(BOT_STATUS_LABEL[status])} · ${role}`
          : resolve(BOT_STATUS_LABEL[status]);
  return (
    <div className="group/bot-row relative min-w-0">
      <button
        type="button"
        data-active={active}
        onClick={() => openThread("bots", environmentId, bot.threadId)}
        className={cn(
          ROW_CLASS,
          featured
            ? "gap-3 rounded-xl border border-sidebar-border/60 bg-sidebar-control-surface/40 p-2.5"
            : "gap-2.5 rounded-lg px-2 py-1.5",
          "pe-12",
        )}
      >
        <BotAvatar
          icon={bot.icon}
          color={bot.color}
          owner={entry}
          size="lg"
          status={status}
          muted={bot.muted}
          interactive
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate text-sm font-medium text-sidebar-foreground">{bot.name}</span>
            {bot.muted ? (
              <BellOffIcon
                className="size-3 shrink-0 text-sidebar-muted-foreground"
                aria-label={gt({ context: "Bot notifications are off" })`Muted`}
              />
            ) : null}
          </span>
          {subtitle !== null ? (
            <span className="truncate text-2xs text-sidebar-muted-foreground">{subtitle}</span>
          ) : null}
        </span>
      </button>
      <div className="absolute inset-y-0 end-1.5 grid items-center justify-items-end *:[grid-area:1/1]">
        {attention.kind === "waiting" ? (
          <span
            className="me-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning/15 px-1 text-2xs font-semibold text-warning-foreground tabular-nums transition-opacity group-hover/bot-row:opacity-0 group-has-focus-visible/bot-row:opacity-0 motion-reduce:transition-none"
            aria-label={gt`${{ count: attention.count }} waiting on you`}
          >
            {attention.count}
          </span>
        ) : attention.kind === "unread" ? (
          <span
            className="me-2 size-1.5 rounded-full bg-info transition-opacity group-hover/bot-row:opacity-0 group-has-focus-visible/bot-row:opacity-0 motion-reduce:transition-none"
            aria-label={gt`New results`}
          />
        ) : null}
        <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/bot-row:opacity-100 group-has-focus-visible/bot-row:opacity-100 motion-reduce:transition-none">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`${{ name: bot.name }} settings`}
                  onClick={() => openBotSettings({ environmentId, botId: bot.id })}
                />
              }
            >
              <Settings2Icon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>
              <T>Bot settings</T>
            </TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={
                    bot.muted ? gt`Unmute ${{ name: bot.name }}` : gt`Mute ${{ name: bot.name }}`
                  }
                  disabled={!canUpdate}
                  onClick={() => void toggleMuted(entry)}
                />
              }
            >
              {bot.muted ? <BellIcon aria-hidden /> : <BellOffIcon aria-hidden />}
            </TooltipTrigger>
            <TooltipPopup>
              {bot.muted
                ? gt({ context: "Bot notifications" })`Unmute`
                : gt({ context: "Bot notifications" })`Mute`}
            </TooltipPopup>
          </Tooltip>
        </span>
      </div>
    </div>
  );
}
