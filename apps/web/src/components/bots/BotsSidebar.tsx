import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BotSidebarGroup,
  type BotsIndex,
  type ScopedBotEntry,
  attentionOf,
  botKey,
  botWaitingLabel,
  groupBotsForSidebar,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { DndContext, type DragEndEvent, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveRestoreIcon,
  BellIcon,
  BellOffIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  ListTreeIcon,
  PencilIcon,
  PlusIcon,
  Settings2Icon,
  UngroupIcon,
} from "lucide-react";
import { useState } from "react";

import { useThreadRouteRef } from "../../hooks/useThreadRouteTarget";
import { cn } from "../../lib/utils";
import { botsEnvironment, useBotAttention, useBotsIndex } from "../../state/bots";
import { textDirection } from "../../textDirection";
import { SIDEBAR_AUTO_SCROLL, SIDEBAR_DRAG_DISTANCE } from "../Sidebar";
import { animateSidebarLayoutChanges } from "../Sidebar.logic";
import { SidebarPointerSensor } from "../Sidebar.pointer";
import { SidebarChromeFooter } from "../sidebar/SidebarChrome";
import {
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "../sidebar/SidebarThreadRow";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarContent, SidebarGroup } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BOT_STATUS_LABEL, BotAvatar } from "./BotAvatar";
import { BotGroupDialog, type BotGroupRequest } from "./BotGroupDialog";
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
      <SidebarChromeFooter />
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
  const [groupDialog, setGroupDialog] = useState<BotGroupRequest | null>(null);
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
  const submitGroup = async (name: string) => {
    if (groupDialog?.kind === "rename") {
      const from = groupDialog.name;
      const { collapsedGroups, toggleGroupCollapsed } = useBotsUiStore.getState();
      if (collapsedGroups[groupKey(from)] === true && collapsedGroups[groupKey(name)] !== true) {
        toggleGroupCollapsed(groupKey(from));
        toggleGroupCollapsed(groupKey(name));
      }
      await Promise.all(
        environmentsWithGroup(index, from).map((environmentId) =>
          arrange(
            environmentId,
            { _tag: "renameGroup", from, to: name },
            gt`Could not update group`,
          ),
        ),
      );
    } else if (defaultEnvironmentId !== null) {
      await arrange(defaultEnvironmentId, { _tag: "addGroup", name }, gt`Could not update group`);
    }
  };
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
          onRename={(name) => setGroupDialog({ kind: "rename", name })}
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
            onClick={() => setGroupDialog({ kind: "add" })}
          >
            <ListTreeIcon aria-hidden />
            <T>New group</T>
          </Button>
        </div>
        {archivedSection}
      </div>
      {groupDialog ? (
        <BotGroupDialog
          request={groupDialog}
          onSubmit={submitGroup}
          onClose={() => setGroupDialog(null)}
        />
      ) : null}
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

  const ungroup = (name: string) =>
    Promise.all(
      environmentsWithGroup(index, name).map((environmentId) =>
        arrange(environmentId, { _tag: "removeGroup", name }, gt`Could not update group`),
      ),
    );

  const moveBot = ({ active, over, collisions }: DragEndEvent) => {
    const ids = shown.map(({ id }) => id);
    const moved = itemById.get(String(active.id));
    // dnd-kit publishes `over` in an effect, one commit behind the measured collisions.
    const overId = collisions?.[0]?.id ?? over?.id;
    const from = ids.indexOf(String(active.id));
    const to = overId === undefined ? -1 : ids.indexOf(String(overId));
    if (moved?.kind !== "bot" || from === -1 || to === -1 || from === to) return;
    const order = arrayMove(ids, from, to);
    const heading = order
      .slice(0, to)
      .flatMap((id) => {
        const item = itemById.get(id);
        return item?.kind === "heading" ? [item] : [];
      })
      .at(-1);
    // Above the first heading is no group's place.
    if (showHeadings && heading === undefined) return;
    const { environmentId, bot } = moved.entry;
    const following = order.slice(to + 1);
    const groupEnd = following.findIndex((id) => itemById.get(id)?.kind === "heading");
    // The server orders one environment's Bots, so the anchor is the next one from the same environment.
    const before = following.slice(0, groupEnd === -1 ? undefined : groupEnd).flatMap((id) => {
      const item = itemById.get(id);
      return item?.kind === "bot" && item.entry.environmentId === environmentId ? [item.entry] : [];
    })[0];
    const drop = { index, order };
    setDropped(drop);
    void arrange(
      environmentId,
      {
        _tag: "moveBot",
        botId: bot.id,
        groupName: heading?.group.name ?? null,
        beforeBotId: before?.bot.id ?? null,
      },
      gt`Could not move Bot`,
    ).then((saved) => {
      if (!saved) setDropped((current) => (current === drop ? null : current));
    });
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={DRAG_MODIFIERS}
      autoScroll={SIDEBAR_AUTO_SCROLL}
      onDragEnd={moveBot}
    >
      <SortableContext items={shown.map(({ id }) => id)} strategy={verticalListSortingStrategy}>
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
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
              <SortableBotRow key={item.id} id={item.id} entry={item.entry} />
            ),
          )}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

/** Sortable so Bots can drop around it, never dragged: groups sort by name. */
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
  const { id, group, collapsed } = props;
  const { name } = group;
  const toggleGroupCollapsed = useBotsUiStore((state) => state.toggleGroupCollapsed);
  const canEdit = useCanArrangeBots(props.environmentId);
  const { setNodeRef, transform, transition } = useSortable({
    id,
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const [menuOpen, setMenuOpen] = useState(false);
  // Right click opens the menu at the pointer; the ⋯ button opens it under the button.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  return (
    <li
      ref={setNodeRef}
      // The gap above is padding: the drag preview sums row heights and ignores margins.
      className="group/bot-group relative flex h-9 shrink-0 list-none items-center pt-1"
      style={{ transform: CSS.Translate.toString(transform), transition }}
      onContextMenu={(event) => {
        // React bubbles events from the portaled menu here; only the heading's own DOM counts.
        if (name === null || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        // The keyboard menu key reports no pointer position.
        setMenuPoint(
          event.clientX === 0 && event.clientY === 0
            ? { x: bounds.left, y: bounds.bottom }
            : { x: event.clientX, y: event.clientY },
        );
        setMenuOpen(true);
      }}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => toggleGroupCollapsed(id)}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md ps-1.5 pe-2.5 text-left text-sm font-medium text-sidebar-foreground/75 outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          name !== null && "any-pointer-coarse:pe-9",
        )}
      >
        <ChevronDownIcon
          className={cn("size-3 shrink-0 text-icon-muted", collapsed && "-rotate-90")}
        />
        <span
          className="min-w-0 flex-1 truncate"
          dir={name === null ? undefined : textDirection(name)}
        >
          {name ?? gt`Ungrouped`}
        </span>
        <span
          className={cn(
            "min-w-3 text-center text-xs font-normal text-secondary-label tabular-nums",
            name !== null &&
              "not-any-pointer-coarse:group-has-[[data-bot-group-action]:focus-visible]/bot-group:opacity-0 not-any-pointer-coarse:group-any-hover/bot-group:opacity-0",
            menuOpen && "not-any-pointer-coarse:opacity-0",
          )}
        >
          {group.bots.length}
        </span>
      </button>
      {name === null ? null : (
        <Menu
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) setMenuPoint(null);
            setMenuOpen(open);
          }}
        >
          {/* Sits over the count, which hides while this shows. The open menu takes the hover. */}
          <span
            className={cn(
              "absolute top-1 right-0.5 bottom-0 flex items-center opacity-0 group-any-hover/bot-group:opacity-100 has-[:focus-visible]:opacity-100 any-pointer-coarse:opacity-100 sm:right-1",
              menuOpen && "opacity-100",
            )}
          >
            <MenuTrigger
              render={
                <Button
                  data-bot-group-action
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Group actions for ${{ name }}`}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
          </span>
          <MenuPopup
            align={menuPoint ? "start" : "end"}
            {...(menuPoint
              ? {
                  sideOffset: 0,
                  anchor: {
                    getBoundingClientRect: () =>
                      DOMRect.fromRect({ x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 }),
                  },
                }
              : {})}
          >
            <MenuItem disabled={!canEdit} onClick={() => props.onRename(name)}>
              <PencilIcon />
              <T>Rename group</T>
            </MenuItem>
            <MenuItem disabled={!canEdit} onClick={() => props.onUngroup(name)}>
              <UngroupIcon />
              <T>Ungroup Bots</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </li>
  );
}

function SortableBotRow(props: { readonly id: string; readonly entry: ScopedBotEntry }) {
  const canArrange = useCanArrangeBots(props.entry.environmentId);
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: canArrange ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      className={cn(isDragging && "relative z-20 rounded-lg bg-sidebar shadow-lg")}
      style={{ transform: CSS.Translate.toString(transform), transition }}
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
