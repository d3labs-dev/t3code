import { useAtomValue } from "@effect/atom-react";
import {
  type BotAvatarExpression,
  type BotAvatarEyes,
  type BotAvatarGlyph,
  type BotAvatarOwner,
  type BotAvatarShape,
  type BotVisualStyle,
  botAvatarExpression,
  DEFAULT_BOT_AVATAR_SHAPE,
  findBotAvatarShape,
  resolveBotAvatarGlyph,
} from "@t3tools/client-runtime/bot-avatar";
import {
  type BotIconGlyph,
  type BotIconInput,
  type BotIconResolution,
  resolveBotIcon,
  upcomingBotIconImage,
} from "@t3tools/client-runtime/bot-icon-rules";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type {
  BotAvatarReference,
  BotIconRules,
  BotIconRulesInput,
  BotStatus,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { type ReactNode, useState } from "react";

import { useNowAfter } from "../../hooks/useDeadline";
import { cn } from "../../lib/utils";
import { botAvatarUrlAtom } from "../../state/assets";
import { useBotIconState } from "../../state/bots";
import { botAvatarPaint } from "./botAvatarPaint";
import { useBotsUiStore } from "./botsUiStore";

export type BotAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASS: Record<BotAvatarSize, string> = {
  xs: "size-4",
  sm: "size-5",
  md: "size-7",
  lg: "size-9",
  xl: "size-18",
};

const EMOJI_CLASS: Record<BotAvatarSize, string> = {
  xs: "text-2xs",
  sm: "text-xs",
  md: "text-base",
  lg: "text-xl",
  xl: "text-4xl",
};

const STATUS_DOT_SIZE_CLASS: Record<BotAvatarSize, string> = {
  xs: "size-1.5",
  sm: "size-2",
  md: "size-2.5",
  lg: "size-3",
  xl: "size-4",
};

const BOT_STATUS_DOT_CLASS: Record<Exclude<BotStatus, "idle">, string> = {
  working: "bg-info",
  waiting: "bg-warning",
  error: "bg-destructive",
};

export const BOT_STATUS_LABEL: Record<BotStatus, string> = {
  idle: msg("Idle", { $context: "Bot status" }),
  working: msg("Working", { $context: "Bot status" }),
  waiting: msg("Waiting", { $context: "Bot status" }),
  error: msg("Error", { $context: "Bot status" }),
};

function BotFace(props: {
  readonly eyes: BotAvatarEyes;
  readonly expression: BotAvatarExpression;
  readonly color: string;
}) {
  const { x, y, gap, scale } = props.eyes;
  const centers = [x - gap, x + gap];
  if (props.expression === "error" || props.expression === "asleep") {
    const reach = 1.45 * scale;
    const strokes = centers.map((cx) =>
      props.expression === "error"
        ? `M${cx - reach} ${y - reach}L${cx + reach} ${y + reach}M${cx + reach} ${y - reach}L${cx - reach} ${y + reach}`
        : `M${cx - 1.7 * scale} ${y - 0.3 * scale}q${1.7 * scale} ${1.9 * scale} ${3.4 * scale} 0`,
    );
    return (
      <path
        d={strokes.join("")}
        fill="none"
        stroke={props.color}
        strokeWidth={1.5 * scale}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    );
  }
  const shift = props.expression === "focused" ? 0.7 * scale : 0;
  const width = (props.expression === "attentive" ? 3.3 : 2.7) * scale;
  const height =
    (props.expression === "attentive" ? 4.5 : props.expression === "focused" ? 3.7 : 4.2) * scale;
  return (
    <g fill={props.color}>
      {centers.map((cx) => (
        <rect
          key={cx}
          x={cx + shift - width / 2}
          y={y - shift - height / 2}
          width={width}
          height={height}
          rx={width / 2}
        />
      ))}
    </g>
  );
}

/** A bare silhouette in the current text color, for pickers. */
export function BotShapeSilhouette(props: {
  readonly shape: BotAvatarShape;
  readonly className?: string;
}) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={props.className} fill="currentColor">
      <path d={props.shape.path} />
    </svg>
  );
}

const AVATAR_IMAGE_CLASS = "size-full rounded-full object-cover";

function StoredBotImage(props: {
  readonly owner: BotAvatarOwner;
  readonly reference: BotAvatarReference;
  readonly fallback: ReactNode;
}) {
  const src = useAtomValue(
    botAvatarUrlAtom({
      environmentId: props.owner.environmentId,
      botId: props.owner.bot.id,
      reference: props.reference,
    }),
  );
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  // Holds the last loaded image while the next one loads, so a timeline swap never flashes.
  const [shownSrc, setShownSrc] = useState(src);
  if (src !== null && src !== shownSrc) setShownSrc(src);
  if (shownSrc === null || shownSrc === brokenSrc) return props.fallback;
  return (
    <img
      src={shownSrc}
      alt=""
      draggable={false}
      className={AVATAR_IMAGE_CLASS}
      onError={() => setBrokenSrc(shownSrc)}
    />
  );
}

function PrefetchBotImage(props: {
  readonly owner: BotAvatarOwner;
  readonly reference: BotAvatarReference;
}) {
  useAtomValue(
    botAvatarUrlAtom({
      environmentId: props.owner.environmentId,
      botId: props.owner.bot.id,
      reference: props.reference,
    }),
  );
  return null;
}

/** One slot (D6): a rule's image or shape replaces the Default Icon. */
function slotGlyph(icon: string, rule: BotIconGlyph): BotAvatarGlyph {
  if (rule === "default") return resolveBotAvatarGlyph(icon);
  if (rule.kind === "image") return resolveBotAvatarGlyph(rule.reference);
  return { kind: "shape", shape: findBotAvatarShape(rule.shapeId) ?? DEFAULT_BOT_AVATAR_SHAPE };
}

export interface ResolvedBotIcon {
  readonly input: BotIconInput;
  readonly resolution: BotIconResolution;
}

/**
 * What the Bot's icon slot shows from `draftRules`, or its saved rules without them.
 * Re-resolves once at each boundary the rules report, never on a tick.
 */
export function useResolvedBotIcon(
  owner: BotAvatarOwner | null,
  icon: string,
  muted: boolean,
  draftRules: BotIconRulesInput | undefined,
): ResolvedBotIcon | null {
  const state = useBotIconState(owner);
  const [deadlineMs, setDeadlineMs] = useState<number | null>(null);
  const nowMs = useNowAfter(deadlineMs);
  if (owner === null || state === null) {
    if (deadlineMs !== null) setDeadlineMs(null);
    return null;
  }
  const serverOffsetMs = toServerClock(owner.environmentId, 0);
  const input: BotIconInput = {
    icon,
    iconRules: draftRules ?? state.iconRules,
    muted,
    nowMs: nowMs + serverOffsetMs,
    ...state.times,
  };
  const resolution = resolveBotIcon(input);
  const nextDeadlineMs =
    resolution.nextChangeAtMs === null ? null : resolution.nextChangeAtMs - serverOffsetMs;
  if (nextDeadlineMs !== deadlineMs) setDeadlineMs(nextDeadlineMs);
  return { input, resolution };
}

export function BotAvatar({
  icon,
  color,
  owner = null,
  size = "md",
  visualStyle,
  status = null,
  muted = false,
  interactive = false,
  defaultIconOnly = false,
  iconRules,
  label,
}: {
  readonly icon: string;
  readonly color: string;
  /** Without it, an icon naming a stored image shows the default shape. */
  readonly owner?: BotAvatarOwner | null;
  readonly size?: BotAvatarSize;
  /** Defaults to the finish chosen in the Bot designer. */
  readonly visualStyle?: BotVisualStyle;
  readonly status?: BotStatus | null;
  readonly muted?: boolean;
  readonly interactive?: boolean;
  /** Shows the Default Icon even when the Bot's icon rules would replace it, as editors do. */
  readonly defaultIconOnly?: boolean;
  /** An editor's draft rules, shown instead of the saved ones against the Bot's live times. */
  readonly iconRules?: BotIconRules | BotIconRulesInput;
  /** Names the avatar for screen readers; without it the avatar is decorative. */
  readonly label?: string;
}) {
  const preferredStyle = useBotsUiStore((state) => state.visualStyle);
  const ruleOwner = defaultIconOnly || muted ? null : owner;
  const resolved = useResolvedBotIcon(ruleOwner, icon, false, iconRules);
  const glyph = slotGlyph(icon, resolved?.resolution.glyph ?? "default");
  const upcoming = resolved ? upcomingBotIconImage(resolved.input, resolved.resolution) : null;
  const paint = botAvatarPaint(color, visualStyle ?? preferredStyle);
  const shapeBody = (shape: BotAvatarShape) => (
    <svg viewBox="0 0 24 24" className="size-full overflow-visible">
      <path d={shape.path} style={paint.body} vectorEffect="non-scaling-stroke" />
      <BotFace
        eyes={shape.eyes}
        expression={botAvatarExpression(status, muted)}
        color={paint.eyes}
      />
    </svg>
  );
  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        SIZE_CLASS[size],
        muted && "opacity-70 grayscale",
        interactive &&
          "transition-transform duration-150 ease-out hover:-translate-y-px group-hover/bot-row:-translate-y-px motion-reduce:transition-none motion-reduce:hover:transform-none motion-reduce:group-hover/bot-row:transform-none",
      )}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      data-bot-avatar
    >
      {glyph.kind === "shape" ? (
        shapeBody(glyph.shape)
      ) : glyph.kind === "emoji" ? (
        <span
          className="flex size-full items-center justify-center rounded-full"
          style={paint.disc}
        >
          <span className={cn("leading-none select-none", EMOJI_CLASS[size])}>{glyph.emoji}</span>
        </span>
      ) : glyph.kind === "image" ? (
        <img src={glyph.src} alt="" draggable={false} className={AVATAR_IMAGE_CLASS} />
      ) : owner === null ? (
        shapeBody(DEFAULT_BOT_AVATAR_SHAPE)
      ) : (
        <StoredBotImage
          owner={owner}
          reference={glyph.reference}
          fallback={shapeBody(DEFAULT_BOT_AVATAR_SHAPE)}
        />
      )}
      {owner !== null && upcoming !== null ? (
        <PrefetchBotImage owner={owner} reference={upcoming} />
      ) : null}
      {status !== null && status !== "idle" ? (
        <span
          className={cn(
            "absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-background",
            STATUS_DOT_SIZE_CLASS[size],
            BOT_STATUS_DOT_CLASS[status],
          )}
        />
      ) : null}
    </span>
  );
}
