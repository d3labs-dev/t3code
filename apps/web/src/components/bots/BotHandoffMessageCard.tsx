import { BOT_THEME_COLOR, DEFAULT_BOT_AVATAR_SHAPE } from "@t3tools/client-runtime/bot-avatar";
import {
  type BotPeerMessage,
  botHandoffPreviewLine,
  botHandoffStatusLabel,
} from "@t3tools/client-runtime/bot-handoff-message";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon, AtSignIcon, ChevronDownIcon, CodeXmlIcon } from "lucide-react";
import { use, useState } from "react";

import { cn } from "../../lib/utils";
import { useBotsIndex } from "../../state/bots";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { findRevealRef } from "../chat/markdownFindContext";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar } from "./BotAvatar";
import { useOpenThreadInMode } from "./botActions";

const STATUS_BADGE_VARIANT: Readonly<
  Record<string, "success" | "warning" | "error" | "secondary">
> = {
  completed: "success",
  waiting: "warning",
  blocked: "warning",
  failed: "error",
};

type BotHandoffMessageCardProps = {
  readonly handoff: BotPeerMessage;
  readonly createdAt: string;
  readonly senderThreadId?: ThreadId | undefined;
};

export function BotHandoffMessageCard(props: BotHandoffMessageCardProps) {
  const ctx = use(TimelineRowCtx);
  return (
    <BotHandoffCard
      {...props}
      environmentId={ctx.activeThreadEnvironmentId}
      timestampFormat={ctx.timestampFormat}
      markdownCwd={ctx.markdownCwd}
    />
  );
}

/** Outside the timeline: the caller supplies what the timeline row context would. */
export function BotHandoffCard({
  handoff,
  createdAt,
  senderThreadId,
  environmentId,
  timestampFormat,
  markdownCwd,
  queued = false,
}: BotHandoffMessageCardProps & {
  readonly environmentId: EnvironmentId;
  readonly timestampFormat: TimestampFormat;
  readonly markdownCwd: string | undefined;
  readonly queued?: boolean;
}) {
  const gt = useGT();
  const index = useBotsIndex();
  const openThreadInMode = useOpenThreadInMode();
  const [expanded, setExpanded] = useState(false);
  const revealRef = findRevealRef(() => setExpanded(true));

  const peerBot =
    handoff.kind === "coding_thread_update" || handoff.kind === "mention"
      ? null
      : ((senderThreadId !== undefined
          ? index.botByThreadKey.get(scopedThreadKey(scopeThreadRef(environmentId, senderThreadId)))
          : undefined) ??
        index.bots.find(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.bot.slug === handoff.botSlug,
        ) ??
        null);

  const linksThread = handoff.kind === "coding_thread_update" || handoff.kind === "mention";
  const targetMode = linksThread ? "threads" : "bots";
  const targetThreadId =
    handoff.kind === "coding_thread_update" || handoff.kind === "mention"
      ? handoff.threadId
      : (peerBot?.bot.threadId ?? senderThreadId ?? null);
  const targetEnvironmentId =
    handoff.kind === "coding_thread_update"
      ? (handoff.environmentId ?? environmentId)
      : environmentId;

  const peerName =
    handoff.kind === "coding_thread_update" || handoff.kind === "mention"
      ? handoff.title
      : (peerBot?.bot.name ?? (handoff.kind === "to_bot" ? handoff.botSlug : handoff.botName));
  const heading =
    handoff.kind === "from_bot"
      ? gt`From ${{ name: peerName }}`
      : handoff.kind === "to_bot"
        ? gt`To ${{ name: peerName }}`
        : handoff.kind === "bot_reply"
          ? gt`Reply from ${{ name: peerName }}`
          : handoff.kind === "mention"
            ? gt`Mentioned in ${{ title: handoff.title }}`
            : handoff.title;
  const openLabel =
    handoff.kind === "coding_thread_update"
      ? gt`Open coding thread ${{ title: handoff.title }}`
      : gt`Open ${{ name: peerName }}`;

  const statusLabel = botHandoffStatusLabel(handoff);
  const statusVariant =
    handoff.kind === "bot_reply" || handoff.kind === "coding_thread_update"
      ? (STATUS_BADGE_VARIANT[handoff.status] ?? "secondary")
      : "secondary";

  const preview = botHandoffPreviewLine(handoff.body);
  const hasMultipleLines = handoff.body.includes("\n") || handoff.body.length > 110;
  const timestamp = formatDayAwareTimestamp(createdAt, timestampFormat);
  const timestampTooltip = formatChatTimestampTooltip(createdAt, timestampFormat);

  return (
    <div
      ref={revealRef}
      data-bot-handoff-card={handoff.kind}
      className={cn(
        "min-w-0 max-w-full rounded-xl border border-border/60 bg-card/55 transition-colors hover:border-border/80",
        queued && "border-dashed",
      )}
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {linksThread ? (
            <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-muted/60 text-muted-foreground">
              {handoff.kind === "mention" ? (
                <AtSignIcon className="size-3.5" aria-hidden />
              ) : (
                <CodeXmlIcon className="size-3.5" aria-hidden />
              )}
            </span>
          ) : (
            <BotAvatar
              icon={peerBot?.bot.icon ?? DEFAULT_BOT_AVATAR_SHAPE.id}
              color={peerBot?.bot.color ?? BOT_THEME_COLOR}
              owner={peerBot}
              size="sm"
            />
          )}
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-xs font-medium text-foreground">{heading}</span>
              {handoff.kind === "coding_thread_update" ? (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  <T>Coding thread</T>
                </span>
              ) : null}
              {statusLabel !== null ? (
                <Badge size="sm" variant={statusVariant}>
                  {statusLabel}
                </Badge>
              ) : null}
            </span>
            {!expanded && preview !== "" ? (
              <span className="truncate text-xs text-muted-foreground">{preview}</span>
            ) : null}
          </span>
          {hasMultipleLines || expanded ? (
            <ChevronDownIcon
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                expanded && "rotate-180",
              )}
              aria-hidden
            />
          ) : null}
        </button>
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="hidden shrink-0 text-2xs text-muted-foreground tabular-nums sm:inline" />
            }
          >
            {timestamp}
          </TooltipTrigger>
          <TooltipPopup>{timestampTooltip}</TooltipPopup>
        </Tooltip>
        {targetThreadId !== null ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={openLabel}
                  onClick={() => openThreadInMode(targetMode, targetEnvironmentId, targetThreadId)}
                />
              }
            >
              <ArrowUpRightIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>
              {handoff.kind === "coding_thread_update" ? gt`Open coding thread` : openLabel}
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
      {expanded && handoff.body !== "" ? (
        <div className="border-t border-border/50 px-3 py-2.5 text-sm">
          <ChatMarkdown
            text={handoff.body}
            cwd={markdownCwd}
            environmentId={environmentId}
            isStreaming={false}
          />
        </div>
      ) : null}
    </div>
  );
}
