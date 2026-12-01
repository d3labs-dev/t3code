import {
  BOT_DOCUMENTS,
  type BotDocuments,
  type BotIconImageInput,
  type BotIconRule,
  type BotIconRules,
  type BotIconRulesInput,
  type BotRecord,
  type BotUpdateInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Record from "effect/Record";

import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  BOT_THEME_COLOR,
  findBotAvatarShape,
  isBotImageIcon,
} from "./botAvatar.ts";
import type { ScopedBotEntry } from "./state/bots.ts";

type BotSettingsField = Exclude<keyof BotRecord & keyof BotUpdateInput, "slug" | "iconRules">;

export interface BotIconTimelineDraftEntry {
  /** Stable client id for React keys, motion and focus. Never saved. */
  readonly key: string;
  /** The last valid committed start; the tile sorts by it. */
  readonly startMinutes: number;
  /** Committed text that couldn't be read; non-null means invalid. */
  readonly invalidText: string | null;
  readonly image: BotIconImageInput;
}

/** Icon rules as the editor holds them, bad values included, until they can be saved. */
export type BotIconRulesDraft = Omit<BotIconRulesInput, "timelines"> & {
  readonly timelines: { readonly [Rule in BotIconRule]: ReadonlyArray<BotIconTimelineDraftEntry> };
  /** The same idea as `invalidText`, for the `lastCalled` shape's start time. */
  readonly lastCalledInvalidText: string | null;
};

export type BotSettingsPatch = Partial<Pick<BotRecord, BotSettingsField>> & {
  readonly iconRules?: BotIconRulesDraft;
};
export type BotSettingsShown = Omit<BotRecord, "iconRules"> & {
  readonly iconRules: BotIconRulesDraft;
};
export type BotIconRulesProblem = "timeline" | "shapes";

export type BotDocumentName = keyof BotDocuments;
export type BotDocumentDrafts = { [Name in BotDocumentName]?: string };

const DOCUMENT_PLACEHOLDERS: { readonly [Name in BotDocumentName]: string } = {
  soul: "Who is this Bot? How should it think, talk and decide?",
  now: "Active threads, open commitments, and next actions (kept concise).",
  memory: "What should this Bot remember between conversations?",
  heartbeat: "What should this Bot keep an eye on during proactive check-ins?",
};

const DOCUMENT_FIELDS = Record.toEntries(BOT_DOCUMENTS).map(([id, document]) => ({
  id,
  ...document,
  placeholder: DOCUMENT_PLACEHOLDERS[id],
}));

/** The documents a Bot's settings show; only the primary Bot has a heartbeat. */
export function botDocumentFields(isPrimary: boolean) {
  return DOCUMENT_FIELDS.filter((document) => isPrimary || !document.primaryOnly);
}

function changedFields(
  bot: BotRecord,
  patch: BotSettingsPatch,
  iconRules: BotIconRulesInput,
  iconRulesEdited: boolean,
): BotSettingsPatch {
  const changes: { [field: string]: unknown } = {};
  for (const [field, value] of Object.entries(patch)) {
    if (
      field !== "iconRules" &&
      value !== undefined &&
      !Equal.equals(value, bot[field as BotSettingsField])
    ) {
      changes[field] = value;
    }
  }
  if (iconRulesEdited || !Equal.equals(iconRules, bot.iconRules)) changes.iconRules = iconRules;
  return changes as BotSettingsPatch;
}

/** The editor's starting point for saved rules; keys are stable for the same saved rules. */
export function botIconRulesDraft(rules: BotIconRules): BotIconRulesDraft {
  return {
    ...rules,
    timelines: Record.map(rules.timelines, (timeline, rule) =>
      timeline.map((entry, index) => ({
        ...entry,
        key: `saved:${rule}:${index}`,
        invalidText: null,
      })),
    ),
    lastCalledInvalidText: null,
  };
}

function iconRulesInput(draft: BotIconRulesDraft): BotIconRulesInput {
  return {
    order: draft.order,
    timelines: Record.map(draft.timelines, (timeline) =>
      timeline.map(({ startMinutes, image }) => ({ startMinutes, image })),
    ),
    ruleShapes: draft.ruleShapes,
    lastCalledShapeAfterMinutes: draft.lastCalledShapeAfterMinutes,
  };
}

/** D32: a rule shape equal to the Default Icon's shape is off, as the server saves it. */
function withoutDefaultIconShape(draft: BotIconRulesDraft, icon: string): BotIconRulesDraft {
  const defaultShapeId = findBotAvatarShape(icon)?.id;
  if (defaultShapeId === undefined) return draft;
  if (!Object.values(draft.ruleShapes).includes(defaultShapeId)) return draft;
  return {
    ...draft,
    ruleShapes: Record.map(draft.ruleShapes, (shapeId) =>
      shapeId === defaultShapeId ? null : shapeId,
    ),
  };
}

function timelineProblem(draft: BotIconRulesDraft): boolean {
  return Object.values(draft.timelines).some(
    (timeline) =>
      timeline.some((entry) => entry.invalidText !== null) ||
      new Set(timeline.map((entry) => entry.startMinutes)).size !== timeline.length,
  );
}

function shapesProblem(draft: BotIconRulesDraft): boolean {
  return (
    draft.ruleShapes.lastCalled !== null &&
    (draft.lastCalledInvalidText !== null || draft.lastCalledShapeAfterMinutes < 1)
  );
}

const hasInvalidText = (draft: BotIconRulesDraft) =>
  draft.lastCalledInvalidText !== null ||
  Object.values(draft.timelines).some((timeline) =>
    timeline.some((entry) => entry.invalidText !== null),
  );

/** The mode the Default Icon turns on (D28); an emoji or anything else turns on neither. */
function activeIconRulesMode(icon: string): BotIconRulesProblem | null {
  if (isBotImageIcon(icon)) return "timeline";
  return findBotAvatarShape(icon) === null ? null : "shapes";
}

/**
 * What would be saved. Only the active mode can block Save; a broken edit in the hidden mode
 * can't be seen or fixed, so that mode is sent as saved (D31 keeps every other edit).
 */
function iconRulesToSave(
  draft: BotIconRulesDraft,
  saved: BotIconRules,
  mode: BotIconRulesProblem | null,
): BotIconRulesInput {
  const input = iconRulesInput(draft);
  const keepTimelines = mode !== "timeline" && timelineProblem(draft);
  const keepShapes = mode !== "shapes" && shapesProblem(draft);
  return {
    ...input,
    timelines: keepTimelines ? saved.timelines : input.timelines,
    ruleShapes: keepShapes
      ? { ...input.ruleShapes, lastCalled: saved.ruleShapes.lastCalled }
      : input.ruleShapes,
    lastCalledShapeAfterMinutes: keepShapes
      ? saved.lastCalledShapeAfterMinutes
      : input.lastCalledShapeAfterMinutes,
  };
}

function iconRulesProblem(
  draft: BotIconRulesDraft,
  mode: BotIconRulesProblem | null,
): BotIconRulesProblem | null {
  if (mode === "timeline" && timelineProblem(draft)) return "timeline";
  if (mode === "shapes" && shapesProblem(draft)) return "shapes";
  return null;
}

function updateInput(
  bot: BotRecord,
  changes: BotSettingsPatch,
  drafts: BotDocumentDrafts,
  dirtyDocuments: ReadonlyArray<BotDocumentName>,
): BotUpdateInput {
  const groupName = changes.groupName === undefined ? undefined : changes.groupName?.trim() || null;
  const documents: BotDocumentDrafts = {};
  for (const id of dirtyDocuments) documents[id] = drafts[id] ?? "";
  return {
    botId: bot.id,
    ...changes,
    ...(changes.name === undefined ? {} : { name: changes.name.trim() }),
    ...(groupName === undefined ? {} : { groupName }),
    ...(dirtyDocuments.length === 0 ? {} : { documents }),
  };
}

function withoutDrafts(
  drafts: BotDocumentDrafts,
  ids: ReadonlyArray<BotDocumentName>,
): BotDocumentDrafts {
  const remaining = { ...drafts };
  for (const id of ids) delete remaining[id];
  return remaining;
}

/**
 * What a Bot's settings show and would save, from its unsaved edits. A saved draft stays on
 * screen until the refreshed documents return the same text; `pendingDrafts` drops those.
 */
export function botSettingsForm(
  bot: BotRecord,
  patch: BotSettingsPatch,
  savedDocuments: BotDocuments | null,
  drafts: BotDocumentDrafts,
) {
  const draftedIds = DOCUMENT_FIELDS.map(({ id }) => id).filter((id) => drafts[id] !== undefined);
  const settled = draftedIds.filter((id) => savedDocuments?.[id] === drafts[id]);
  const dirtyDocuments = draftedIds.filter((id) => savedDocuments?.[id] !== drafts[id]);
  const edited = { ...bot, ...patch };
  const shown: BotSettingsShown = {
    ...edited,
    iconRules: withoutDefaultIconShape(
      patch.iconRules ?? botIconRulesDraft(bot.iconRules),
      edited.icon,
    ),
  };
  const mode = activeIconRulesMode(shown.icon);
  const changes = changedFields(
    bot,
    patch,
    iconRulesToSave(shown.iconRules, bot.iconRules, mode),
    hasInvalidText(shown.iconRules),
  );
  const changeCount = Object.keys(changes).length + dirtyDocuments.length;
  const nameMissing = shown.name.trim() === "";
  const problem = iconRulesProblem(shown.iconRules, mode);
  return {
    shown,
    nameMissing,
    iconRulesProblem: problem,
    changeCount,
    dirtyDocuments,
    pendingDrafts: settled.length === 0 ? drafts : withoutDrafts(drafts, settled),
    saveInput:
      changeCount === 0 || nameMissing || problem !== null
        ? null
        : updateInput(bot, changes, drafts, dirtyDocuments),
  };
}

const SUGGESTED_BOT_GROUPS = ["Engineering", "Operations", "Creative"];

/** The groups this environment's active Bots already use, or starter names when there are none. */
export function botGroupSuggestions(
  bots: ReadonlyArray<ScopedBotEntry>,
  environmentId: EnvironmentId | null,
): ReadonlyArray<string> {
  const existing = [
    ...new Set(
      bots.flatMap(({ environmentId: botEnvironmentId, bot }) =>
        botEnvironmentId === environmentId && bot.groupName !== null && bot.archivedAt === null
          ? [bot.groupName]
          : [],
      ),
    ),
  ].sort((left, right) => left.localeCompare(right));
  return existing.length > 0 ? existing : SUGGESTED_BOT_GROUPS;
}

const RANDOM_COLORS = BOT_AVATAR_COLORS.flatMap((option) =>
  option.value === BOT_THEME_COLOR ? [] : [option.value],
);

/** A different shape and solid color for the new-Bot shuffle; `random` behaves like Math.random. */
export function shuffleBotIdentity(
  current: { readonly icon: string; readonly color: string },
  random: () => number,
) {
  const pickOther = (options: ReadonlyArray<string>, value: string) => {
    const others = options.filter((option) => option !== value);
    return others[Math.floor(random() * others.length)] ?? value;
  };
  return {
    icon: pickOther(
      BOT_AVATAR_SHAPES.map((shape) => shape.id),
      current.icon,
    ),
    color: pickOther(RANDOM_COLORS, current.color),
  };
}
