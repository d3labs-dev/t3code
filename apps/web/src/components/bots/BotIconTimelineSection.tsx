import { useAtomValue } from "@effect/atom-react";
import type { BotAvatarOwner } from "@t3tools/client-runtime/bot-avatar";
import type {
  BotIconRulesDraft,
  BotIconTimelineDraftEntry,
} from "@t3tools/client-runtime/bot-form";
import { formatBotIconMinutes } from "@t3tools/client-runtime/bot-icon-duration";
import {
  BOT_ICON_MAX_START_MINUTES,
  BOT_ICON_TIMELINE_MAX_ENTRIES,
  BotAvatarReference,
  type BotIconImageInput,
  type BotIconRule,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import { ImageOffIcon, PlusIcon, XIcon } from "lucide-react";
import {
  type DragEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useId,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { useStableCallback } from "../../hooks/useStableCallback";
import { cn, randomUUID } from "../../lib/utils";
import { assetEnvironment, botAvatarUrlAtom } from "../../state/assets";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  BOT_ICON_RULE_COPY,
  BotIconNowBadge,
  BotIconRuleOrderList,
  type BotIconRuleSectionProps,
  BotIconSlotStatus,
  BotIconTimeField,
} from "./BotIconRuleParts";
import { readAvatarImage } from "./readAvatarImage";

const TIMELINE_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const TIMELINE_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp)$/i;
const SUGGESTED_STEP_MINUTES = 15;
const SLIDE_MS = 150;
const isBotAvatarReference = Schema.is(BotAvatarReference);

/** A tile whose file is being read: a new entry when `key` is null, else a replacement. */
interface ReadTarget {
  readonly rule: BotIconRule;
  readonly key: string | null;
}

type TimelineProblem =
  | { readonly kind: "unreadable" }
  | { readonly kind: "duplicate"; readonly minutes: number };

/** Some systems report no MIME type for a dropped file, so its extension decides. */
function isTimelineImageFile(file: File): boolean {
  return file.type === ""
    ? TIMELINE_IMAGE_EXTENSION.test(file.name)
    : TIMELINE_IMAGE_TYPES.includes(file.type);
}

function hasFiles(event: DragEvent) {
  return event.dataTransfer.types.includes("Files");
}

function suggestedStartMinutes(timeline: ReadonlyArray<BotIconTimelineDraftEntry>): number {
  if (timeline.length === 0) return 0;
  return Math.max(...timeline.map((entry) => entry.startMinutes)) + SUGGESTED_STEP_MINUTES;
}

function sortedByStart(timeline: ReadonlyArray<BotIconTimelineDraftEntry>) {
  return timeline.toSorted((a, b) => a.startMinutes - b.startMinutes);
}

function withTimeline(
  rules: BotIconRulesDraft,
  rule: BotIconRule,
  timeline: ReadonlyArray<BotIconTimelineDraftEntry>,
): BotIconRulesDraft {
  return { ...rules, timelines: { ...rules.timelines, [rule]: timeline } };
}

/** Entries flagged in track order: unreadable text, or a minute an earlier tile already uses. */
function timelineProblems(timeline: ReadonlyArray<BotIconTimelineDraftEntry>) {
  const seen = new Set<number>();
  const problems = new Map<string, TimelineProblem>();
  for (const entry of timeline) {
    if (entry.invalidText !== null) {
      problems.set(entry.key, { kind: "unreadable" });
    } else if (seen.has(entry.startMinutes)) {
      problems.set(entry.key, { kind: "duplicate", minutes: entry.startMinutes });
    }
    seen.add(entry.startMinutes);
  }
  return problems;
}

/** The entry showing now: the latest start the holding rule has reached. */
function currentEntryKey(
  timeline: ReadonlyArray<BotIconTimelineDraftEntry>,
  elapsedMinutes: number,
): string | null {
  let current: BotIconTimelineDraftEntry | null = null;
  for (const entry of timeline) {
    if (
      entry.startMinutes <= elapsedMinutes &&
      (current === null || entry.startMinutes > current.startMinutes)
    ) {
      current = entry;
    }
  }
  return current?.key ?? null;
}

const entryTimeText = (entry: BotIconTimelineDraftEntry) =>
  entry.invalidText ?? formatBotIconMinutes(entry.startMinutes);

/** Timeline images per rule, while the Default Icon is an image (spec §1-5). */
export function BotIconTimelineSection(props: BotIconRuleSectionProps) {
  const gt = useGT();
  const resolve = useMessages();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chooserTarget = useRef<ReadTarget | null>(null);
  const tiles = useRef(new Map<string, HTMLElement>());
  const imageButtons = useRef(new Map<string, HTMLButtonElement>());
  const timeFields = useRef(new Map<string, HTMLInputElement>());
  const addButtons = useRef(new Map<BotIconRule, HTMLButtonElement>());
  const [reading, setReading] = useState<ReadTarget | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const { rules, disabled, muted, resolution } = props;
  const locked = disabled || reading !== null;
  const holdingRule = muted ? null : resolution.rule;

  const ruleTitle = (rule: BotIconRule) => resolve(BOT_ICON_RULE_COPY[rule].title);

  const register =
    <Key, Element extends HTMLElement>(map: RefObject<Map<Key, Element>>, key: Key) =>
    (element: Element | null) => {
      if (element === null) map.current.delete(key);
      else map.current.set(key, element);
    };

  /** Applies a change, sliding tiles that changed place there over 150 ms (spec §4.3). */
  const changeTimeline = (
    rule: BotIconRule,
    timeline: ReadonlyArray<BotIconTimelineDraftEntry>,
  ) => {
    const before = new Map<string, number>();
    for (const entry of rules.timelines[rule]) {
      const tile = tiles.current.get(entry.key);
      if (tile !== undefined) before.set(entry.key, tile.getBoundingClientRect().left);
    }
    flushSync(() => props.onRulesChange(withTimeline(rules, rule, timeline)));
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const [key, left] of before) {
      const tile = tiles.current.get(key);
      const offset = tile === undefined ? 0 : left - tile.getBoundingClientRect().left;
      if (tile === undefined || offset === 0) continue;
      tile.animate([{ transform: `translateX(${offset}px)` }, { transform: "none" }], {
        duration: SLIDE_MS,
        easing: "ease-out",
      });
    }
  };

  const commitTime = (rule: BotIconRule, key: string, minutes: number | null, text: string) => {
    const timeline = rules.timelines[rule];
    const field = timeFields.current.get(key);
    const committedWithEnter = field !== undefined && document.activeElement === field;
    const updated = timeline.map((entry) =>
      entry.key !== key
        ? entry
        : minutes === null
          ? { ...entry, invalidText: text }
          : { ...entry, startMinutes: minutes, invalidText: null },
    );
    const clashes =
      minutes !== null &&
      timeline.some((entry) => entry.key !== key && entry.startMinutes === minutes);
    changeTimeline(rule, minutes === null || clashes ? updated : sortedByStart(updated));
    if (committedWithEnter) timeFields.current.get(key)?.focus();
  };

  const revertInvalidTime = (rule: BotIconRule, entry: BotIconTimelineDraftEntry) => {
    changeTimeline(
      rule,
      rules.timelines[rule].map((candidate) =>
        candidate.key === entry.key ? { ...candidate, invalidText: null } : candidate,
      ),
    );
  };

  const removeEntry = (rule: BotIconRule, key: string) => {
    const timeline = rules.timelines[rule];
    const index = timeline.findIndex((entry) => entry.key === key);
    const nextKey = timeline[index + 1]?.key;
    changeTimeline(
      rule,
      timeline.filter((entry) => entry.key !== key),
    );
    const next = nextKey === undefined ? undefined : imageButtons.current.get(nextKey);
    (next ?? addButtons.current.get(rule))?.focus();
  };

  // Called after the file is read, so it must see the rules as they are then.
  const applyImage = useStableCallback((target: ReadTarget, image: string) => {
    const timeline = rules.timelines[target.rule];
    if (target.key !== null) {
      changeTimeline(
        target.rule,
        timeline.map((entry) => (entry.key === target.key ? { ...entry, image } : entry)),
      );
      return;
    }
    if (timeline.length >= BOT_ICON_TIMELINE_MAX_ENTRIES) return;
    const startMinutes = suggestedStartMinutes(timeline);
    const key = randomUUID();
    const entry: BotIconTimelineDraftEntry = {
      key,
      startMinutes,
      invalidText:
        startMinutes > BOT_ICON_MAX_START_MINUTES ? formatBotIconMinutes(startMinutes) : null,
      image,
    };
    changeTimeline(target.rule, [...timeline, entry]);
    const field = timeFields.current.get(key);
    field?.focus();
    field?.select();
  });

  const readFile = async (target: ReadTarget, file: File | undefined) => {
    if (file === undefined) return;
    if (!isTimelineImageFile(file)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Unsupported image"),
          description: gt("Choose a PNG, JPEG or WebP. GIFs can't be used in an icon timeline."),
        }),
      );
      return;
    }
    setReading(target);
    let image: string | null = null;
    try {
      image = await readAvatarImage(file);
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not read image"),
          description: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    setReading(null);
    if (image !== null) applyImage(target, image);
  };

  const chooseFile = (target: ReadTarget) => {
    chooserTarget.current = target;
    fileInputRef.current?.click();
  };

  /** Drop handlers for a tile that takes a file; every other part of a card refuses drops. */
  const dropProps = (id: string, target: ReadTarget, accepts: boolean) => ({
    "data-dragging": (accepts && dropTarget === id) || undefined,
    onDragOver: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = accepts ? "copy" : "none";
      if (accepts && dropTarget !== id) setDropTarget(id);
    },
    onDragLeave: (event: DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      if (dropTarget === id) setDropTarget(null);
    },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setDropTarget(null);
      if (accepts) void readFile(target, event.dataTransfer.files[0]);
    },
  });

  const refuseDrops = {
    onDragOver: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    },
    onDrop: (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    },
  };

  const renderAdornment = (rule: BotIconRule) => {
    const count = rules.timelines[rule].length;
    return (
      <>
        {holdingRule === rule ? (
          <BotIconNowBadge elapsedMinutes={resolution.elapsedMinutes} />
        ) : null}
        <span
          className={cn(
            "font-mono text-2xs tabular-nums",
            count >= BOT_ICON_TIMELINE_MAX_ENTRIES
              ? "text-warning-foreground"
              : "text-muted-foreground",
          )}
        >
          {count}/{BOT_ICON_TIMELINE_MAX_ENTRIES}
        </span>
      </>
    );
  };

  const renderTrack = (rule: BotIconRule) => {
    const title = ruleTitle(rule);
    const timeline = rules.timelines[rule];
    const problems = timelineProblems(timeline);
    const firstProblem = problems.values().next().value;
    const problemId = `${baseId}-${rule}-problem`;
    const adding = reading?.rule === rule && reading.key === null;
    const full = timeline.length >= BOT_ICON_TIMELINE_MAX_ENTRIES;
    const currentKey =
      holdingRule === rule && resolution.elapsedMinutes !== null
        ? currentEntryKey(timeline, resolution.elapsedMinutes)
        : null;
    const addId = `${rule}:add`;
    const addAccepts = !locked && !full;
    return (
      <div>
        <div className="flex items-start gap-4 px-3 pt-2 pb-3">
          <div className="relative flex w-fit gap-2">
            {timeline.length > 0 || adding ? (
              <span
                aria-hidden
                className="absolute inset-x-9 top-[1.6875rem] h-px bg-foreground/12"
              />
            ) : null}
            {timeline.map((entry, index) => {
              const time = entryTimeText(entry);
              const problem = problems.get(entry.key);
              return (
                <div
                  key={entry.key}
                  ref={register(tiles, entry.key)}
                  className="group/tile relative flex w-18 flex-col items-center gap-1.5"
                >
                  <EntryImage
                    owner={props.owner}
                    image={entry.image}
                    reading={reading?.key === entry.key}
                    current={currentKey === entry.key}
                    buttonRef={register(imageButtons, entry.key)}
                    buttonProps={{
                      "aria-label": gt("Replace image at {time}", { time }),
                      disabled: locked,
                      onClick: () => chooseFile({ rule, key: entry.key }),
                      ...dropProps(entry.key, { rule, key: entry.key }, !locked),
                    }}
                    remove={
                      <Button
                        type="button"
                        size="icon-tiny"
                        variant="ghost-muted"
                        aria-label={gt("Remove image at {time}", { time })}
                        disabled={locked}
                        onClick={() => removeEntry(rule, entry.key)}
                      >
                        <XIcon aria-hidden />
                      </Button>
                    }
                  />
                  <span
                    className="relative"
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || entry.invalidText === null) return;
                      // Reverting the field must not also close the dialog around it.
                      event.stopPropagation();
                      revertInvalidTime(rule, entry);
                    }}
                  >
                    <BotIconTimeField
                      ref={register(timeFields, entry.key)}
                      minutes={entry.startMinutes}
                      invalidText={entry.invalidText}
                      invalid={problem !== undefined}
                      disabled={disabled}
                      aria-label={gt("Start time for image {n} of {rule}", {
                        n: index + 1,
                        rule: title,
                      })}
                      {...(problem === undefined ? {} : { "aria-describedby": problemId })}
                      onCommit={(minutes, text) => commitTime(rule, entry.key, minutes, text)}
                    />
                  </span>
                </div>
              );
            })}
            {adding ? (
              <div className="relative flex w-18 flex-col items-center gap-1.5">
                <span className="relative flex size-13.5 items-center justify-center rounded-full bg-popover">
                  <span className="flex size-12 items-center justify-center rounded-full bg-muted">
                    <Spinner size="md" tone="muted" />
                  </span>
                </span>
                <BotIconTimeField
                  minutes={suggestedStartMinutes(timeline)}
                  invalidText={null}
                  disabled
                  aria-label={gt("Start time for image {n} of {rule}", {
                    n: timeline.length + 1,
                    rule: title,
                  })}
                  onCommit={() => {}}
                />
              </div>
            ) : null}
            <AddTile
              buttonRef={register(addButtons, rule)}
              full={full}
              dragging={dropTarget === addId && addAccepts}
              buttonProps={{
                "aria-label": gt("Add an image to {rule}", { rule: title }),
                disabled: !addAccepts,
                onClick: () => chooseFile({ rule, key: null }),
                ...dropProps(addId, { rule, key: null }, addAccepts),
              }}
            />
          </div>
          {timeline.length === 0 && !adding ? (
            <span className="flex h-13.5 items-center text-xs text-muted-foreground">
              <T>No images yet. This rule is skipped.</T>
            </span>
          ) : null}
        </div>
        {firstProblem === undefined ? null : (
          <p id={problemId} className="px-3 pb-2.5 text-2xs text-destructive">
            {firstProblem.kind === "unreadable"
              ? gt("Use a whole number of minutes, hours or days, like 15m, 16h or 2d.")
              : gt("Another image in this rule already starts at {time}.", {
                  time: formatBotIconMinutes(firstProblem.minutes),
                })}
          </p>
        )}
      </div>
    );
  };

  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={labelId} {...refuseDrops}>
      <input
        ref={fileInputRef}
        type="file"
        accept={TIMELINE_IMAGE_TYPES.join(",")}
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(event) => {
          const target = chooserTarget.current;
          chooserTarget.current = null;
          if (target !== null) void readFile(target, event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />
      <div className="flex items-baseline justify-between gap-2">
        <span id={labelId} className="text-xs font-medium text-muted-foreground">
          <T>Icon timeline</T>
        </span>
        <BotIconSlotStatus muted={muted} rule={holdingRule} />
      </div>
      <p className="text-2xs text-muted-foreground">
        <T>
          Swap the icon as time passes. When more than one rule applies, the higher one wins. Times
          are whole minutes, hours or days, like 15m, 16h or 2d. PNG, JPEG or WebP, cropped to a
          circle.
        </T>
      </p>
      <div className="mt-2">
        <BotIconRuleOrderList
          label={gt("Icon rules, highest first")}
          mode="timeline"
          order={rules.order}
          onOrderChange={(order) => props.onRulesChange({ ...rules, order })}
          disabled={disabled}
          renderHeaderAdornment={renderAdornment}
          renderBody={renderTrack}
        />
      </div>
    </section>
  );
}

interface TileButtonProps {
  readonly "aria-label": string;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly "data-dragging": true | undefined;
  readonly onDragOver: (event: DragEvent) => void;
  readonly onDragLeave: (event: DragEvent) => void;
  readonly onDrop: (event: DragEvent) => void;
}

const TILE_BUTTON_CLASS =
  "flex size-12 cursor-pointer items-center justify-center overflow-hidden rounded-full outline-none disabled:pointer-events-none";

function AddTile({
  buttonRef,
  full,
  dragging,
  buttonProps,
}: {
  readonly buttonRef: Ref<HTMLButtonElement>;
  readonly full: boolean;
  readonly dragging: boolean;
  readonly buttonProps: TileButtonProps;
}) {
  const label = full ? <T>Full</T> : dragging ? <T>Drop to add</T> : <T>Add</T>;
  const tile = (
    <div className="relative flex w-18 flex-col items-center gap-1.5">
      <span className="flex size-13.5 items-center justify-center rounded-full bg-popover">
        <button
          ref={buttonRef}
          type="button"
          {...buttonProps}
          className={cn(
            TILE_BUTTON_CLASS,
            "border border-dashed border-border text-muted-foreground transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-64 data-dragging:border-solid data-dragging:border-ring data-dragging:bg-accent/40 data-dragging:ring-2 data-dragging:ring-ring/40 motion-reduce:transition-none",
          )}
        >
          <PlusIcon className="size-4.5" aria-hidden />
        </button>
      </span>
      <span className={cn("text-xs whitespace-nowrap text-muted-foreground", full && "opacity-64")}>
        {label}
      </span>
    </div>
  );
  if (!full) return tile;
  return (
    <Tooltip>
      <TooltipTrigger render={tile} />
      <TooltipPopup>
        <T>Up to 6 images per rule</T>
      </TooltipPopup>
    </Tooltip>
  );
}

/** A tile's image: a new upload as is, or a stored one with its loading and missing states. */
function EntryImage(props: {
  readonly owner: BotAvatarOwner | null;
  readonly image: BotIconImageInput;
  readonly reading: boolean;
  readonly current: boolean;
  readonly buttonRef: Ref<HTMLButtonElement>;
  readonly buttonProps: TileButtonProps;
  readonly remove: ReactNode;
}) {
  const { owner, image, ...view } = props;
  if (!isBotAvatarReference(image)) {
    return <EntryImageView {...view} state={{ kind: "shown", src: image }} />;
  }
  if (owner === null) return <EntryImageView {...view} state={{ kind: "missing" }} />;
  return <StoredEntryImage {...view} owner={owner} reference={image} />;
}

type EntryImageState =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "shown"; readonly src: string; readonly onError?: () => void };

type EntryImageViewProps = Omit<Parameters<typeof EntryImage>[0], "owner" | "image">;

function StoredEntryImage(
  props: EntryImageViewProps & {
    readonly owner: BotAvatarOwner;
    readonly reference: BotAvatarReference;
  },
) {
  const { owner, reference, ...view } = props;
  const environmentId = owner.environmentId;
  const botId = owner.bot.id;
  const src = useAtomValue(botAvatarUrlAtom({ environmentId, botId, reference }));
  const urlResult = useAtomValue(
    assetEnvironment.createUrl({
      environmentId,
      input: { resource: { _tag: "bot-avatar", botId, avatar: reference } },
    }),
  );
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const state: EntryImageState =
    urlResult._tag === "Failure" || (src !== null && src === brokenSrc)
      ? { kind: "missing" }
      : src === null
        ? { kind: "loading" }
        : { kind: "shown", src, onError: () => setBrokenSrc(src) };
  return <EntryImageView {...view} state={state} />;
}

function EntryImageView({
  state,
  reading,
  current,
  buttonRef,
  buttonProps,
  remove,
}: EntryImageViewProps & { readonly state: EntryImageState }) {
  const missing = state.kind === "missing" && !reading;
  const button = (
    <button
      ref={buttonRef}
      type="button"
      {...buttonProps}
      className={cn(TILE_BUTTON_CLASS, "bg-muted disabled:opacity-64")}
    >
      {reading ? (
        <Spinner size="md" tone="muted" />
      ) : state.kind === "shown" ? (
        <img
          src={state.src}
          alt=""
          draggable={false}
          className="size-full object-cover"
          onError={state.onError}
        />
      ) : state.kind === "loading" ? (
        <span className="size-full bg-muted motion-safe:animate-skeleton" />
      ) : (
        <ImageOffIcon className="size-4.5 text-muted-foreground" aria-hidden />
      )}
    </button>
  );
  return (
    <span
      className={cn(
        "relative flex size-13.5 items-center justify-center rounded-full bg-popover has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-ring",
        current && "ring-2 ring-success",
        missing && "ring-1 ring-warning/70",
        buttonProps["data-dragging"] && "ring-2 ring-ring/40",
      )}
    >
      {missing ? (
        <Tooltip>
          <TooltipTrigger render={button} />
          <TooltipPopup>
            <T>Couldn't load this image. Replace or remove it.</T>
          </TooltipPopup>
        </Tooltip>
      ) : (
        button
      )}
      <span className="absolute -top-0.5 -right-0.5 flex rounded-full border border-input bg-popover opacity-0 transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 pointer-coarse:opacity-100 motion-reduce:transition-none">
        {remove}
      </span>
    </span>
  );
}
