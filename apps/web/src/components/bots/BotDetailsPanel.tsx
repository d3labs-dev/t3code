import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  activityOf,
  BOT_STATUS_LABEL,
  type ScopedBotEntry,
} from "@t3tools/client-runtime/state/bots";
import type { BotStatus } from "@t3tools/contracts/bot";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { T, useGT, useMessages } from "gt-react";
import { BellIcon, BellOffIcon, Settings2Icon, SettingsIcon, StarIcon } from "lucide-react";

import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { useBotActivity } from "../../state/botActivity";
import { botsEnvironment } from "../../state/bots";
import { CaptainThreadsPanel } from "../chat/CaptainThreadsPanel";
import { OpenInPicker } from "../chat/OpenInPicker";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar } from "./BotAvatar";
import { useToggleBotMuted } from "./botActions";
import { useBotsUiStore } from "./botsUiStore";
import { BotWorkSection } from "./BotWorkList";

const STATUS_TEXT_CLASS: Record<Exclude<BotStatus, "idle">, string> = {
  working: "text-info-foreground",
  waiting: "text-warning-foreground",
  error: "text-destructive",
};

const STATUS_DOT_CLASS: Record<Exclude<BotStatus, "idle">, string> = {
  working: "bg-info",
  waiting: "bg-warning",
  error: "bg-destructive",
};

export function BotDetailsPanel({
  entry,
  keybindings,
  availableEditors,
  showOpenInPicker,
  openInShortcutEnabled,
}: {
  readonly entry: ScopedBotEntry;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly showOpenInPicker: boolean;
  readonly openInShortcutEnabled: boolean;
}) {
  const gt = useGT();
  const openBotSettings = useBotsUiStore((state) => state.openBotSettings);
  const openSettings = () =>
    openBotSettings({ environmentId: entry.environmentId, botId: entry.bot.id });
  return (
    <div className="flex min-w-0 flex-col" data-bot-details-panel>
      <BotDetailsHeader entry={entry} onOpenSettings={openSettings} />
      <ThreadDetailsSection
        headingId="bot-details-workspace-heading"
        title={gt`Workspace`}
        separated={false}
        showHeading={false}
      >
        <div className="flex flex-col">
          {showOpenInPicker ? (
            <OpenInPicker
              openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
                keybindings,
                "editor.openFavorite",
              )}
              environmentId={entry.environmentId}
              availableEditors={availableEditors}
              openInCwd={entry.bot.folderPath}
              enableShortcut={openInShortcutEnabled}
              displayMode="panel"
            />
          ) : null}
          <ThreadDetailsControl variant="ghost" onClick={openSettings}>
            <Settings2Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              <T>Bot settings</T>
            </span>
          </ThreadDetailsControl>
        </div>
      </ThreadDetailsSection>
      <div className="border-t border-border/65">
        <CaptainThreadsPanel threadRef={scopeThreadRef(entry.environmentId, entry.bot.threadId)} />
      </div>
      <BotWorkSection entry={entry} />
      <ThreadAutomationsPanel environmentId={entry.environmentId} threadId={entry.bot.threadId} />
      <ThreadRelationshipsPanel
        environmentId={entry.environmentId}
        threadId={entry.bot.threadId}
        showLineage={false}
        showSideChats
      />
    </div>
  );
}

function BotDetailsHeader(props: {
  readonly entry: ScopedBotEntry;
  readonly onOpenSettings: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { entry } = props;
  const { bot, environmentId } = entry;
  const { status } = activityOf(useBotActivity(), entry);
  const canUpdate = useAtomValue(botsEnvironment.updateBot.permissionAtom(environmentId));
  const toggleMuted = useToggleBotMuted();
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-4 pt-3 pb-2">
      <BotAvatar
        icon={bot.icon}
        color={bot.color}
        owner={entry}
        size="md"
        status={status}
        muted={bot.muted}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate text-sm font-semibold text-foreground">{bot.name}</span>
          {bot.isPrimary ? (
            <StarIcon
              className="size-3 shrink-0 fill-current text-muted-foreground/70"
              aria-label={gt`Primary Bot`}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-2xs">
          {bot.role.trim() !== "" ? (
            <>
              <span className="truncate text-muted-foreground">{bot.role.trim()}</span>
              <span className="text-muted-foreground/50" aria-hidden>
                ·
              </span>
            </>
          ) : null}
          {bot.archivedAt !== null ? (
            <span className="shrink-0 text-muted-foreground">
              <T>Archived</T>
            </span>
          ) : status === "idle" ? (
            <span className="shrink-0 text-muted-foreground">
              {bot.muted
                ? gt({ context: "Bot notifications are off" })`Muted`
                : resolve(BOT_STATUS_LABEL.idle)}
            </span>
          ) : (
            <span
              className={cn(
                "flex shrink-0 items-center gap-1 font-medium",
                STATUS_TEXT_CLASS[status],
              )}
            >
              <span className={cn("size-1.5 rounded-full", STATUS_DOT_CLASS[status])} aria-hidden />
              {resolve(BOT_STATUS_LABEL[status])}
            </span>
          )}
        </span>
      </div>
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={
                bot.muted ? gt`Unmute ${{ name: bot.name }}` : gt`Mute ${{ name: bot.name }}`
              }
              disabled={!canUpdate}
              onClick={() => void toggleMuted(entry)}
            >
              {bot.muted ? (
                <BellOffIcon className="size-3.5" aria-hidden />
              ) : (
                <BellIcon className="size-3.5" aria-hidden />
              )}
            </ThreadDetailsControl>
          }
        />
        <TooltipPopup>
          {bot.muted
            ? gt({ context: "Bot notifications" })`Unmute`
            : gt({ context: "Bot notifications" })`Mute`}
        </TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Bot settings`}
              onClick={props.onOpenSettings}
            >
              <SettingsIcon className="size-3.5" aria-hidden />
            </ThreadDetailsControl>
          }
        />
        <TooltipPopup>
          <T>Bot settings</T>
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}
