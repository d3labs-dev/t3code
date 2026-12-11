import { BOT_THEME_COLOR, DEFAULT_BOT_AVATAR_SHAPE } from "@t3tools/client-runtime/bot-avatar";
import {
  type BotPeerMessage,
  botHandoffPreviewLine,
} from "@t3tools/client-runtime/bot-handoff-message";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, AtSignIcon, ChevronDownIcon } from "lucide-react";
import { use, useState } from "react";

import { cn } from "../../lib/utils";
import { useBotsIndex } from "../../state/bots";
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "../../timestampFormat";
import ChatMarkdown from "../ChatMarkdown";
import { findRevealRef } from "../chat/markdownFindContext";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar } from "./BotAvatar";
import { useOpenThreadInMode } from "./botActions";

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

function BotHandoffCard({
  handoff,
  createdAt,
  senderThreadId,
  environmentId,
  timestampFormat,
  markdownCwd,
}: BotHandoffMessageCardProps & {
  readonly environmentId: EnvironmentId;
  readonly timestampFormat: TimestampFormat;
  readonly markdownCwd: string | undefined;
}) {
  const gt = useGT();
  const index = useBotsIndex();
  const openThreadInMode = useOpenThreadInMode();
  const [expanded, setExpanded] = useState(false);
  const revealRef = findRevealRef(() => setExpanded(true));

  const peerBot =
    handoff.kind === "mention"
      ? null
      : ((senderThreadId !== undefined
          ? index.botByThreadKey.get(scopedThreadKey(scopeThreadRef(environmentId, senderThreadId)))
          : undefined) ??
        index.bots.find(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.bot.slug === handoff.botSlug,
        ) ??
        null);

  const linksThread = handoff.kind === "mention";
  const targetMode = linksThread ? "threads" : "bots";
  const targetThreadId =
    handoff.kind === "mention"
      ? handoff.threadId
      : (peerBot?.bot.threadId ?? senderThreadId ?? null);

  const peerName =
    handoff.kind === "mention"
      ? handoff.title
      : (peerBot?.bot.name ?? (handoff.kind === "to_bot" ? handoff.botSlug : handoff.botName));
  const heading =
    handoff.kind === "from_bot"
      ? gt`From ${{ name: peerName }}`
      : handoff.kind === "to_bot"
        ? gt`To ${{ name: peerName }}`
        : gt`Mentioned in ${{ title: handoff.title }}`;
  const openLabel = gt`Open ${{ name: peerName }}`;

  const preview = botHandoffPreviewLine(handoff.body);
  const hasMultipleLines = handoff.body.includes("\n") || handoff.body.length > 110;
  const timestamp = formatDayAwareTimestamp(createdAt, timestampFormat);
  const timestampTooltip = formatChatTimestampTooltip(createdAt, timestampFormat);

  return (
    <div
      ref={revealRef}
      data-bot-handoff-card={handoff.kind}
      className="min-w-0 max-w-full rounded-xl border border-border/60 bg-card/55 transition-colors hover:border-border/80"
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
              <AtSignIcon className="size-3.5" aria-hidden />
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
                  onClick={() => openThreadInMode(targetMode, environmentId, targetThreadId)}
                />
              }
            >
              <ArrowUpRightIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>{openLabel}</TooltipPopup>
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
