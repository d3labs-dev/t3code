import {
  type BotAvatarReference,
  type BotAvatarShapeId,
  type BotIconImageInput,
  type BotIconRule,
  type BotIconRulesInput,
  type BotIconTimelineEntryInput,
  type BotRosterEntry,
  isBotAvatarReference,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { findBotAvatarShape, isBotImageIcon } from "./botAvatar.ts";

export type BotIconGlyph =
  | "default"
  | { readonly kind: "image"; readonly reference: BotIconImageInput }
  | { readonly kind: "shape"; readonly shapeId: BotAvatarShapeId };

export interface BotIconInput {
  /** The Default Icon, `BotRecord.icon`. */
  readonly icon: string;
  /** The saved rules, or an editor's draft of them. */
  readonly iconRules: BotIconRulesInput;
  readonly muted: boolean;
  readonly nowMs: number;
  /** Minute 0 of each rule, or null while the rule does not apply. */
  readonly workStartMs: number | null;
  readonly leftForYouSinceMs: number | null;
  readonly lastActionMs: number | null;
}

export interface BotIconResolution {
  readonly glyph: BotIconGlyph;
  /** The rule holding the slot, or null while the Default Icon shows. */
  readonly rule: BotIconRule | null;
  /** The earliest future moment the glyph could change without new input. */
  readonly nextChangeAtMs: number | null;
}

const MINUTE_MS = 60_000;

export interface BotLeftForYouInput {
  readonly oldestBlockingRequestMs: number | null;
  readonly deliveredMs: number | null;
  readonly erroredMs: number | null;
  readonly lastVisitedMs: number | null;
}

/** A thread never visited has nothing unread, as in the Bot list. */
export function isUnreadSinceVisit(atMs: number | null, lastVisitedMs: number | null): boolean {
  return atMs !== null && lastVisitedMs !== null && atMs > lastVisitedMs;
}

/**
 * Minute 0 of `leftOnDelivered`: a question or approval waiting on you (D17), or a
 * delivery (D18) or error (D23) you have not visited since. A new run replaces both.
 */
export function botLeftForYouSinceMs(input: BotLeftForYouInput): number | null {
  const unread = (ms: number | null) => (isUnreadSinceVisit(ms, input.lastVisitedMs) ? ms : null);
  const candidates = [
    input.oldestBlockingRequestMs,
    unread(input.deliveredMs),
    unread(input.erroredMs),
  ];
  let since: number | null = null;
  for (const ms of candidates) if (ms !== null) since = earliest(since, ms);
  return since;
}

export type BotIconTimes = Pick<BotIconInput, "workStartMs" | "leftForYouSinceMs" | "lastActionMs">;

const isoMs = (iso: string | null): number | null =>
  iso === null ? null : Option.getOrNull(Option.map(DateTime.make(iso), DateTime.toEpochMillis));

const utcMs = (at: DateTime.Utc | null): number | null =>
  at === null ? null : DateTime.toEpochMillis(at);

/** Minute 0 of each rule, from the Bot's roster entry and its own thread's shell. */
export function botIconInputs(
  entry: Pick<BotRosterEntry, "workingSince" | "deliveredAt" | "erroredAt">,
  shell: Pick<OrchestrationV2ThreadShell, "pendingRequests" | "lastVisitedAt" | "updatedAt"> | null,
): BotIconTimes {
  let oldestBlockingRequestMs: number | null = null;
  for (const request of shell?.pendingRequests ?? []) {
    if (request.blocking) {
      const askedMs = DateTime.toEpochMillis(request.createdAt);
      oldestBlockingRequestMs = earliest(oldestBlockingRequestMs, askedMs);
    }
  }
  return {
    workStartMs: isoMs(entry.workingSince),
    leftForYouSinceMs: botLeftForYouSinceMs({
      oldestBlockingRequestMs,
      deliveredMs: isoMs(entry.deliveredAt),
      erroredMs: isoMs(entry.erroredAt),
      lastVisitedMs: utcMs(shell?.lastVisitedAt ?? null),
    }),
    lastActionMs: shell === null ? null : utcMs(shell.updatedAt),
  };
}

const DEFAULT_ICON: BotIconResolution = { glyph: "default", rule: null, nextChangeAtMs: null };

function ruleStartMs(input: BotIconInput, rule: BotIconRule): number | null {
  switch (rule) {
    case "workDuration":
      return input.workStartMs;
    case "leftOnDelivered":
      return input.leftForYouSinceMs;
    case "lastCalled":
      return input.lastActionMs;
  }
}

function earliest(a: number | null, b: number): number {
  return a === null ? b : Math.min(a, b);
}

function resolveTimelines(input: BotIconInput): BotIconResolution {
  let nextChangeAtMs: number | null = null;
  for (const rule of input.iconRules.order) {
    const startMs = ruleStartMs(input, rule);
    if (startMs === null) continue;
    const elapsedMinutes = Math.floor((input.nowMs - startMs) / MINUTE_MS);
    let current: BotIconTimelineEntryInput | null = null;
    let nextStartMinutes: number | null = null;
    for (const entry of input.iconRules.timelines[rule]) {
      if (entry.startMinutes <= elapsedMinutes) {
        if (current === null || entry.startMinutes > current.startMinutes) current = entry;
      } else {
        nextStartMinutes = earliest(nextStartMinutes, entry.startMinutes);
      }
    }
    if (nextStartMinutes !== null) {
      nextChangeAtMs = earliest(nextChangeAtMs, startMs + nextStartMinutes * MINUTE_MS);
    }
    if (current !== null) {
      return { glyph: { kind: "image", reference: current.image }, rule, nextChangeAtMs };
    }
  }
  return { glyph: "default", rule: null, nextChangeAtMs };
}

function resolveRuleShapes(input: BotIconInput, defaultShapeId: string): BotIconResolution {
  let nextChangeAtMs: number | null = null;
  for (const rule of input.iconRules.order) {
    const startMs = ruleStartMs(input, rule);
    const shape = findBotAvatarShape(input.iconRules.ruleShapes[rule] ?? "");
    // D32: a pick equal to the Default Icon's shape means the rule is off.
    if (startMs === null || shape === null || shape.id === defaultShapeId) continue;
    if (rule === "lastCalled") {
      const holdsAtMs = startMs + input.iconRules.lastCalledShapeAfterMinutes * MINUTE_MS;
      if (input.nowMs < holdsAtMs) {
        nextChangeAtMs = earliest(nextChangeAtMs, holdsAtMs);
        continue;
      }
    }
    return { glyph: { kind: "shape", shapeId: shape.id }, rule, nextChangeAtMs };
  }
  return { glyph: "default", rule: null, nextChangeAtMs };
}

/**
 * What a Bot's icon slot shows: a timeline image, a rule shape, or its Default Icon.
 * The first rule in the Bot's order that holds the slot wins (D2, D7, D27).
 */
export function resolveBotIcon(input: BotIconInput): BotIconResolution {
  if (input.muted) return DEFAULT_ICON;
  if (isBotImageIcon(input.icon)) return resolveTimelines(input);
  const defaultShape = findBotAvatarShape(input.icon);
  if (defaultShape !== null) return resolveRuleShapes(input, defaultShape.id);
  return DEFAULT_ICON;
}

/** The stored timeline image due at `nextChangeAtMs`, to load before it shows. */
export function upcomingBotIconImage(
  input: BotIconInput,
  resolution: BotIconResolution,
): BotAvatarReference | null {
  if (resolution.nextChangeAtMs === null) return null;
  const upcoming = resolveBotIcon({ ...input, nowMs: resolution.nextChangeAtMs }).glyph;
  if (upcoming === "default" || upcoming.kind !== "image") return null;
  return isBotAvatarReference(upcoming.reference) ? upcoming.reference : null;
}
