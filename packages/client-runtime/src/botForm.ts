import {
  BOT_CODING_THREADS_TOOL,
  BOT_DEFAULT_TOOLS,
  BOT_DOCUMENTS,
  BOT_ICON_STEP_MAX_AFTER_MINUTES,
  BOT_ICON_STEPS_MAX,
  type BotAvatarState,
  type BotDocumentName,
  type BotDocuments,
  type BotIconRules,
  type BotIconStep,
  type BotRecord,
  type BotUpdateInput,
  type EnvironmentId,
  botDocumentFits,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Record from "effect/Record";
import { msg, type Msg } from "gt-i18n";

import { BOT_AVATAR_COLORS, BOT_AVATAR_SHAPES, BOT_THEME_COLOR } from "./botAvatar.ts";
import type { BotsIndex } from "./state/bots.ts";

type BotSettingsField = Exclude<keyof BotRecord & keyof BotUpdateInput, "slug">;
type BotSettings = Pick<BotRecord, BotSettingsField> & { readonly iconRules: BotIconRules };
export type BotSettingsPatch = Partial<BotSettings>;

export type BotDocumentDrafts = { [Name in BotDocumentName]?: string };

const DOCUMENT_PLACEHOLDERS: { readonly [Name in BotDocumentName]: string } = {
  soul: msg("Who is this Bot? How should it think, talk and decide?"),
  now: msg("Active threads, open commitments, and next actions (kept concise)."),
  memory: msg("What should this Bot remember between conversations?"),
  team: msg("Rules every Bot follows, such as how they hand off work."),
};

/** The documents a Bot's settings show. `shared` ones are the same in every Bot's settings. */
export const BOT_DOCUMENT_FIELDS = Record.toEntries(BOT_DOCUMENTS).map(([id, document]) => ({
  id,
  ...document,
  placeholder: DOCUMENT_PLACEHOLDERS[id],
  shared: id === "team",
}));

function changedFields(saved: BotSettings, patch: BotSettingsPatch): BotSettingsPatch {
  const changes: { [field: string]: unknown } = {};
  for (const [field, value] of Object.entries(patch)) {
    if (value !== undefined && !Equal.equals(value, saved[field as keyof BotSettings])) {
      changes[field] = value;
    }
  }
  return changes as BotSettingsPatch;
}

/**
 * The switches a Bot's settings show, each over the tools it grants. Read, Glob, Grep and
 * AskUserQuestion have none: every new Bot gets them and no switch takes them away.
 */
export const BOT_CAPABILITIES: ReadonlyArray<{
  readonly id: "editFiles" | "web" | "shell" | "codingThreads";
  readonly label: string | Msg;
  readonly description: string;
  readonly tools: ReadonlyArray<string>;
}> = [
  {
    id: "editFiles",
    label: msg("Edit files"),
    description: msg("Write and edit files. It can always read them."),
    tools: ["Write", "Edit"],
  },
  {
    id: "web",
    label: msg({ context: "Bot capability to search and browse the web" })`Web`,
    description: msg("Search the web and fetch pages."),
    tools: ["WebSearch", "WebFetch"],
  },
  {
    id: "shell",
    label: msg({ context: "Bot capability to run terminal commands" })`Shell`,
    description: msg("Run terminal commands."),
    tools: ["Bash"],
  },
  {
    id: "codingThreads",
    label: msg("Coding threads"),
    description: msg(
      "Start, message and settle threads in your projects. Starting one needs Shell.",
    ),
    tools: [BOT_CODING_THREADS_TOOL],
  },
];

type BotCapability = (typeof BOT_CAPABILITIES)[number];

export const hasBotCapability = (tools: ReadonlyArray<string>, capability: BotCapability) =>
  capability.tools.some((tool) => tools.includes(tool));

export const withBotCapability = (
  tools: ReadonlyArray<string>,
  capability: BotCapability,
  on: boolean,
): ReadonlyArray<string> => [
  ...tools.filter((tool) => !capability.tools.includes(tool)),
  ...(on ? capability.tools : []),
];

const DEFAULT_TOOLS: ReadonlySet<string> = new Set(BOT_DEFAULT_TOOLS);

/** Tools a Bot holds that no switch covers and a new Bot doesn't get, such as `NotebookEdit`. */
export const extraBotTools = (tools: ReadonlyArray<string>) =>
  tools.filter((tool) => !DEFAULT_TOOLS.has(tool));

const sameNames = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((name) => right.includes(name));

/** The icon states the settings edit, in the order they show. */
export const BOT_ICON_STATES: ReadonlyArray<{
  readonly state: BotAvatarState;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    state: "working",
    label: msg({ context: "Bot avatar state" })`Working`,
    description: msg("Time since it started working. Breaks under 15 minutes don't reset it."),
  },
  {
    state: "needsYou",
    label: msg({ context: "Bot avatar state" })`Needs you`,
    description: msg("Time since it asked you something or replied."),
  },
  {
    state: "error",
    label: msg({ context: "Bot avatar state" })`Error`,
    description: msg("Time since its last run failed."),
  },
  {
    state: "idle",
    label: msg({ context: "Bot avatar state" })`Idle`,
    description: msg("Time since it finished, once you've seen its reply."),
  },
];

/** Replaces one state's steps, dropping it when none are left; other states, known or not, stay. */
export function withIconSteps(
  rules: BotIconRules,
  state: string,
  steps: ReadonlyArray<BotIconStep>,
): BotIconRules {
  const others = Object.fromEntries(Object.entries(rules).filter(([key]) => key !== state));
  return steps.length === 0 ? others : { ...others, [state]: steps };
}

const iconStepCount = (rules: BotIconRules): number =>
  Object.values(rules).reduce((count, steps) => count + steps.length, 0);

/** A new step for `steps`: at once when there is none, else half an hour past the last. */
export function nextIconStep(steps: ReadonlyArray<BotIconStep>, icon: string): BotIconStep {
  const last = Math.max(-30, ...steps.map((step) => step.after));
  return { after: Math.min(last + 30, BOT_ICON_STEP_MAX_AFTER_MINUTES), icon };
}

export const canAddIconStep = (rules: BotIconRules): boolean =>
  iconStepCount(rules) < BOT_ICON_STEPS_MAX;

/** Steps of one state that start at the same minute as an earlier one; the server refuses them. */
export function duplicateIconSteps(steps: ReadonlyArray<BotIconStep>): ReadonlySet<number> {
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  steps.forEach((step, index) => {
    if (seen.has(step.after)) duplicates.add(index);
    seen.add(step.after);
  });
  return duplicates;
}

const UNIT_MINUTES = { m: 1, h: 60, d: 24 * 60 } as const;

/** A step's delay as the editor shows it: `45m`, `2h`, `1d`. */
export function formatIconStepAfter(after: number): string {
  if (after > 0 && after % UNIT_MINUTES.d === 0) return `${after / UNIT_MINUTES.d}d`;
  if (after > 0 && after % UNIT_MINUTES.h === 0) return `${after / UNIT_MINUTES.h}h`;
  return `${after}m`;
}

/** Minutes for a typed delay like `45`, `45m`, `2h` or `1d`; null when it is not one. */
export function parseIconStepAfter(text: string): number | null {
  const match = /^\s*(\d+)\s*([mhd])?\s*$/i.exec(text);
  if (match === null) return null;
  const unit = (match[2]?.toLowerCase() ?? "m") as keyof typeof UNIT_MINUTES;
  const minutes = Number(match[1]) * UNIT_MINUTES[unit];
  return minutes <= BOT_ICON_STEP_MAX_AFTER_MINUTES ? minutes : null;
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
 * Edited icon rules save whole.
 */
export function botSettingsForm(
  bot: BotRecord,
  patch: BotSettingsPatch,
  savedDocuments: BotDocuments | null,
  drafts: BotDocumentDrafts,
  savedIconRules: BotIconRules = {},
) {
  const draftedIds = BOT_DOCUMENT_FIELDS.map(({ id }) => id).filter(
    (id) => drafts[id] !== undefined,
  );
  const settled = draftedIds.filter((id) => savedDocuments?.[id] === drafts[id]);
  const dirtyDocuments = draftedIds.filter((id) => savedDocuments?.[id] !== drafts[id]);
  const overBudgetDocument = dirtyDocuments.find(
    (id) => !botDocumentFits(id, savedDocuments?.[id] ?? "", drafts[id] ?? ""),
  );
  const saved = { ...bot, iconRules: savedIconRules };
  // Switches reorder the tools, and a Bot reads them as a set.
  const { tools, ...rest } = patch;
  const changes = changedFields(
    saved,
    tools !== undefined && sameNames(tools, bot.tools) ? rest : patch,
  );
  const changeCount = Object.keys(changes).length + dirtyDocuments.length;
  const shown = { ...saved, ...patch };
  const nameMissing = shown.name.trim() === "";
  const iconRulesInvalid = Object.values(shown.iconRules).some(
    (steps) => duplicateIconSteps(steps).size > 0,
  );
  return {
    shown,
    nameMissing,
    iconRulesInvalid,
    changeCount,
    dirtyDocuments,
    overBudgetDocument,
    pendingDrafts: settled.length === 0 ? drafts : withoutDrafts(drafts, settled),
    saveInput:
      changeCount === 0 || nameMissing || iconRulesInvalid || overBudgetDocument !== undefined
        ? null
        : updateInput(bot, changes, drafts, dirtyDocuments),
  };
}

const SUGGESTED_BOT_GROUPS = ["Engineering", "Operations", "Creative"];

/**
 * The groups this environment's active Bots already use or its sidebar added, or starter names
 * when there are none.
 */
export function botGroupSuggestions(
  index: Pick<BotsIndex, "bots" | "groups">,
  environmentId: EnvironmentId | null,
): ReadonlyArray<string> {
  const existing = [
    ...new Set([
      ...index.bots.flatMap(({ environmentId: botEnvironmentId, bot }) =>
        botEnvironmentId === environmentId && bot.groupName !== null && bot.archivedAt === null
          ? [bot.groupName]
          : [],
      ),
      ...index.groups.flatMap((group) =>
        group.environmentId === environmentId ? [group.name] : [],
      ),
    ]),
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
