import {
  DndContext,
  type DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { BotAvatarOwner, BotVisualStyle } from "@t3tools/client-runtime/bot-avatar";
import type { BotIconRulesDraft } from "@t3tools/client-runtime/bot-form";
import {
  formatBotIconMinutes,
  parseBotIconMinutes,
} from "@t3tools/client-runtime/bot-icon-duration";
import type { BotIconGlyph, BotIconTimes } from "@t3tools/client-runtime/bot-icon-rules";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { BotIconRule } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon } from "lucide-react";
import { type ReactNode, type Ref, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useNowAfter } from "../../hooks/useDeadline";
import { useLiveRegion } from "../../hooks/useLiveRegion";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useResolvedBotIcon } from "./BotAvatar";

/** @public */
export const BOT_ICON_RULE_COPY = {
  workDuration: {
    title: msg("Working", { $context: "Bot icon rule" }),
    timeline: msg("How long the Bot has been working. Starts over after it waits on you."),
    shapes: msg("While the Bot works."),
  },
  leftOnDelivered: {
    title: msg("Left for you", { $context: "Bot icon rule" }),
    timeline: msg("How long a reply, question or approval has been waiting for you."),
    shapes: msg("While a reply is unread, a question or approval waits, or after an error."),
  },
  lastCalled: {
    title: msg("Since last activity", { $context: "Bot icon rule" }),
    timeline: msg("How long since the Bot last saw any action."),
    shapes: msg("Once the Bot has been quiet this long."),
  },
} satisfies Record<BotIconRule, Record<"title" | BotIconRuleMode, string>>;

/** Image timelines while the Default Icon is an image, shapes while it is a built-in shape. */
type BotIconRuleMode = "timeline" | "shapes";

export interface DraftBotIconResolution {
  /** The rule holding the slot; null while muted or while the Default Icon shows. */
  readonly rule: BotIconRule | null;
  readonly glyph: BotIconGlyph;
  /** Whole minutes since the holding rule's minute 0. */
  readonly elapsedMinutes: number | null;
}

/** What each rule section receives; extend only through the shared contract. */
export interface BotIconRuleSectionProps {
  readonly icon: string;
  readonly color: string;
  readonly visualStyle: BotVisualStyle | undefined;
  readonly owner: BotAvatarOwner | null;
  readonly rules: BotIconRulesDraft;
  readonly onRulesChange: (next: BotIconRulesDraft) => void;
  readonly muted: boolean;
  readonly disabled: boolean;
  readonly resolution: DraftBotIconResolution;
}

const MINUTE_MS = 60_000;

const RULE_START: Record<BotIconRule, keyof BotIconTimes> = {
  workDuration: "workStartMs",
  leftOnDelivered: "leftForYouSinceMs",
  lastCalled: "lastActionMs",
};

/**
 * What the Bot would show with the draft settings, against its live times. Unlike avatars, the
 * editor's elapsed time also refreshes once a minute while a rule holds the slot.
 */
export function useDraftBotIconResolution(
  owner: BotAvatarOwner | null,
  icon: string,
  rules: BotIconRulesDraft | undefined,
  muted: boolean,
): DraftBotIconResolution {
  const resolved = useResolvedBotIcon(owner, icon, muted, rules);
  const [deadlineMs, setDeadlineMs] = useState<number | null>(null);
  const nowMs = useNowAfter(deadlineMs);
  const rule = resolved?.resolution.rule ?? null;
  const startMs = resolved === null || rule === null ? null : resolved.input[RULE_START[rule]];
  if (owner === null || resolved === null || rule === null || startMs === null) {
    if (deadlineMs !== null) setDeadlineMs(null);
    return { rule, glyph: resolved?.resolution.glyph ?? "default", elapsedMinutes: null };
  }
  const serverOffsetMs = toServerClock(owner.environmentId, 0);
  const elapsedMinutes = Math.floor((nowMs + serverOffsetMs - startMs) / MINUTE_MS);
  const nextMinuteMs = startMs + (elapsedMinutes + 1) * MINUTE_MS - serverOffsetMs;
  const { nextChangeAtMs } = resolved.resolution;
  const nextDeadlineMs =
    nextChangeAtMs === null
      ? nextMinuteMs
      : Math.min(nextMinuteMs, nextChangeAtMs - serverOffsetMs);
  if (nextDeadlineMs !== deadlineMs) setDeadlineMs(nextDeadlineMs);
  return { rule, glyph: resolved.resolution.glyph, elapsedMinutes };
}

/**
 * The section's status line while no rule carries the now badge.
 * @public
 */
export function BotIconSlotStatus(props: {
  readonly muted: boolean;
  readonly rule: BotIconRule | null;
}) {
  if (!props.muted && props.rule !== null) return null;
  return (
    <span className="text-2xs text-muted-foreground">
      {props.muted ? (
        <T>Muted: only the Default Icon shows</T>
      ) : (
        <T>Showing the Default Icon now</T>
      )}
    </span>
  );
}

/** @public */
export function BotIconNowBadge(props: { readonly elapsedMinutes?: number | null }) {
  const gt = useGT();
  const elapsed = props.elapsedMinutes ?? null;
  return (
    <span className="shrink-0 rounded-sm bg-success/12 px-1 text-2xs whitespace-nowrap text-success-foreground">
      {elapsed === null
        ? gt("Showing now")
        : gt("Showing now · {elapsed}", { elapsed: formatBotIconMinutes(elapsed) })}
    </span>
  );
}

/**
 * A start time typed as `15m`, `16h` or `2d`, committed on Enter or blur. It shows the draft:
 * `invalidText` while set, else the short form of `minutes`. A commit reports the minutes, or
 * null with the text when it can't be read or is below `min`.
 */
export function BotIconTimeField({
  ref,
  minutes,
  invalidText,
  onCommit,
  invalid = false,
  min = 0,
  disabled = false,
  placeholder = "0m",
  ...aria
}: {
  readonly ref?: Ref<HTMLInputElement>;
  readonly minutes: number;
  readonly invalidText: string | null;
  readonly onCommit: (minutes: number | null, text: string) => void;
  readonly invalid?: boolean;
  readonly min?: number;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly "aria-label": string;
  readonly "aria-describedby"?: string;
}) {
  const committed = invalidText ?? formatBotIconMinutes(minutes);
  const [typed, setTyped] = useState<string | null>(null);
  const commit = () => {
    if (typed === null) return;
    setTyped(null);
    if (typed === committed) return;
    const parsed = parseBotIconMinutes(typed);
    onCommit(parsed !== null && parsed >= min ? parsed : null, typed);
  };
  return (
    <Input
      ref={ref}
      nativeInput
      size="sm"
      font="mono"
      className="w-15 *:text-center"
      spellCheck={false}
      autoComplete="off"
      disabled={disabled}
      placeholder={placeholder}
      aria-label={aria["aria-label"]}
      aria-describedby={aria["aria-describedby"]}
      aria-invalid={invalid || undefined}
      value={typed ?? committed}
      onChange={(event) => setTyped(event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape" && typed !== null && typed !== committed) {
          // Reverting the field must not also close the dialog around it.
          event.stopPropagation();
          setTyped(null);
        }
      }}
    />
  );
}

function movedRule(
  order: ReadonlyArray<BotIconRule>,
  rule: BotIconRule,
  to: number,
): ReadonlyArray<BotIconRule> {
  const next = order.filter((candidate) => candidate !== rule);
  next.splice(to, 0, rule);
  return next;
}

const ITEM_SURFACE = "rounded-xl border border-border/60 bg-card/40 shadow-xs/5";

/**
 * The Bot's rule order, shared by both icon modes: cards for timelines, rows in one group for
 * shapes. Keyboard users reorder with the step buttons, which keep focus; every move is
 * announced.
 */
export function BotIconRuleOrderList(props: {
  readonly label: string;
  readonly mode: BotIconRuleMode;
  readonly order: ReadonlyArray<BotIconRule>;
  readonly onOrderChange: (order: ReadonlyArray<BotIconRule>) => void;
  readonly disabled: boolean;
  /** Between the title and the grip, such as the now badge and a count. */
  readonly renderHeaderAdornment?: (rule: BotIconRule) => ReactNode;
  /** Under the header, such as a card's timeline track. */
  readonly renderBody?: (rule: BotIconRule) => ReactNode;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { regionRef, announce } = useLiveRegion();
  const { order } = props;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const move = (rule: BotIconRule, to: number) => {
    if (to < 0 || to >= order.length || order.indexOf(rule) === to) return;
    props.onOrderChange(movedRule(order, rule, to));
    announce(
      gt("{rule} moved to position {position}", {
        rule: resolve(BOT_ICON_RULE_COPY[rule].title),
        position: to + 1,
      }),
    );
  };
  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null) return;
    const rule = order.find((candidate) => candidate === event.active.id);
    const to = order.findIndex((candidate) => candidate === event.over?.id);
    if (rule !== undefined && to !== -1) move(rule, to);
  };
  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={[...order]} strategy={verticalListSortingStrategy}>
          <ol
            aria-label={props.label}
            className={
              props.mode === "timeline"
                ? "flex flex-col gap-2"
                : cn("divide-y divide-border/50", ITEM_SURFACE)
            }
          >
            {order.map((rule, index) => (
              <BotIconRuleOrderItem
                key={rule}
                rule={rule}
                mode={props.mode}
                title={resolve(BOT_ICON_RULE_COPY[rule].title)}
                description={resolve(BOT_ICON_RULE_COPY[rule][props.mode])}
                position={index + 1}
                count={order.length}
                disabled={props.disabled}
                adornment={props.renderHeaderAdornment?.(rule)}
                body={props.renderBody?.(rule)}
                onMove={(steps) => move(rule, index + steps)}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      <div ref={regionRef} aria-live="polite" className="sr-only" />
    </>
  );
}

function BotIconRuleOrderItem(props: {
  readonly rule: BotIconRule;
  readonly mode: BotIconRuleMode;
  readonly title: string;
  readonly description: string;
  readonly position: number;
  readonly count: number;
  readonly disabled: boolean;
  readonly adornment: ReactNode;
  readonly body: ReactNode;
  readonly onMove: (steps: number) => void;
}) {
  const gt = useGT();
  const { title } = props;
  const upRef = useRef<HTMLButtonElement>(null);
  const downRef = useRef<HTMLButtonElement>(null);
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: props.rule, disabled: props.disabled });
  const step = (steps: number) => {
    // React moves the item's DOM node, which drops focus, so the new order commits first.
    flushSync(() => props.onMove(steps));
    const pressed = steps < 0 ? upRef.current : downRef.current;
    const other = steps < 0 ? downRef.current : upRef.current;
    (pressed?.disabled ? other : pressed)?.focus();
  };
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        props.mode === "timeline" && ITEM_SURFACE,
        isDragging && "relative z-10 rounded-xl bg-background shadow-md",
      )}
    >
      <div
        className={cn(
          "grid grid-cols-[1rem_minmax(0,1fr)_auto_auto_auto] items-center gap-x-2 ps-3 pe-1.5",
          props.mode === "timeline" ? "pt-2.5 pb-1" : "py-2.5",
        )}
      >
        <span className="text-xs tabular-nums text-muted-foreground">{props.position}</span>
        <span className="flex min-w-0 flex-col">
          <span className="text-sm font-medium text-foreground">{title}</span>
          <span className="text-xs text-muted-foreground">{props.description}</span>
        </span>
        <span className="flex items-center gap-2">{props.adornment}</span>
        <span
          ref={setActivatorNodeRef}
          {...listeners}
          aria-hidden
          className={cn(
            "flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
            props.disabled && "pointer-events-none opacity-64",
          )}
        >
          <GripVerticalIcon className="size-3.5" />
        </span>
        <span className="flex items-center gap-0.5">
          <Button
            ref={upRef}
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            disabled={props.disabled || props.position === 1}
            aria-label={gt("Move {rule} up", { rule: title })}
            onClick={() => step(-1)}
          >
            <ArrowUpIcon />
          </Button>
          <Button
            ref={downRef}
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            disabled={props.disabled || props.position === props.count}
            aria-label={gt("Move {rule} down", { rule: title })}
            onClick={() => step(1)}
          >
            <ArrowDownIcon />
          </Button>
        </span>
      </div>
      {props.body}
    </li>
  );
}
