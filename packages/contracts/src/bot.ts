import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  OmittedWhenNull,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ServerProviderSkill } from "./server.ts";

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;

export const BotTaskId = TrimmedNonEmptyString.pipe(Schema.brand("BotTaskId"));
export type BotTaskId = typeof BotTaskId.Type;

const BOT_SLUG_MAX_LENGTH = 40;
const BOT_FALLBACK_SLUG = "bot";

export const BotSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/),
).pipe(Schema.brand("BotSlug"));
export type BotSlug = typeof BotSlug.Type;

export function slugifyBotName(name: string): BotSlug {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, BOT_SLUG_MAX_LENGTH)
    .replace(/-$/, "");
  return BotSlug.make(slug || BOT_FALLBACK_SLUG);
}

export const BOT_DEFAULT_ICON = "squircle";
export const BOT_DEFAULT_COLOR = "#6366f1";

const BOT_AVATAR_IMAGE_TYPES = ["webp", "png", "jpeg", "gif"] as const;
export const BotAvatarImageType = Schema.Literals(BOT_AVATAR_IMAGE_TYPES);
export type BotAvatarImageType = typeof BotAvatarImageType.Type;

const BOT_AVATAR_REFERENCE_PREFIX = "avatar:";
const BOT_AVATAR_FILE_PREFIX = "avatar-";

/** An icon naming an image in the Bot's folder by the SHA-256 of its bytes. */
export const BotAvatarReference = Schema.String.check(
  Schema.isPattern(
    new RegExp(
      `^${BOT_AVATAR_REFERENCE_PREFIX}[\\da-f]{64}\\.(?:${BOT_AVATAR_IMAGE_TYPES.join("|")})$`,
    ),
  ),
).pipe(Schema.brand("BotAvatarReference"));
export type BotAvatarReference = typeof BotAvatarReference.Type;
export const isBotAvatarReference = Schema.is(BotAvatarReference);

export const botAvatarReference = (sha256Hex: string, type: BotAvatarImageType) =>
  BotAvatarReference.make(`${BOT_AVATAR_REFERENCE_PREFIX}${sha256Hex}.${type}`);

export const botAvatarFileName = (reference: BotAvatarReference) =>
  `${BOT_AVATAR_FILE_PREFIX}${reference.slice(BOT_AVATAR_REFERENCE_PREFIX.length)}`;

export const botAvatarReferenceFromFileName = (fileName: string) => {
  if (!fileName.startsWith(BOT_AVATAR_FILE_PREFIX)) return null;
  const reference = `${BOT_AVATAR_REFERENCE_PREFIX}${fileName.slice(BOT_AVATAR_FILE_PREFIX.length)}`;
  return isBotAvatarReference(reference) ? reference : null;
};

const BotNames = Schema.Array(TrimmedNonEmptyString);

export const BotSystemPromptMode = Schema.Literals(["custom", "preset"]);
export type BotSystemPromptMode = typeof BotSystemPromptMode.Type;

export const BotStatus = Schema.Literals(["idle", "working", "waiting", "error"]);
export type BotStatus = typeof BotStatus.Type;

/** What a Bot's avatar reacts to. `needsYou` covers a pending question and an unread reply. */
export const BotAvatarState = Schema.Literals(["working", "needsYou", "error", "idle"]);
export type BotAvatarState = typeof BotAvatarState.Type;
export const isBotAvatarState = Schema.is(BotAvatarState);

export const BOT_ICON_STEP_MAX_AFTER_MINUTES = 30 * 24 * 60;
export const BOT_ICON_STEPS_MAX = 12;

export const BotIconStep = Schema.Struct({
  /** Minutes in the state before this icon shows. */
  after: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: BOT_ICON_STEP_MAX_AFTER_MINUTES }),
  ),
  icon: TrimmedNonEmptyString,
});
export type BotIconStep = typeof BotIconStep.Type;

/** Keyed by avatar state. String keys, so a client that predates a state keeps its steps. */
export const BotIconRules = Schema.Record(Schema.String, Schema.Array(BotIconStep));
export type BotIconRules = typeof BotIconRules.Type;

/**
 * Only `open` is open: `held` waits for its requester to start it, `blocked` for the target's
 * `bot_done`, and the rest are final. Coding-thread tasks are never held.
 */
export const BotTaskStatus = Schema.Literals(["held", "open", "done", "blocked", "cancelled"]);

/** How long a task may stay open or blocked before its owner and requester are woken about it. */
export const BOT_TASK_DEFAULT_STALE_AFTER_MINUTES = 24 * 60;
const BOT_TASK_MAX_STALE_AFTER_MINUTES = 30 * 24 * 60;
export type BotTaskStatus = typeof BotTaskStatus.Type;

const BotEditableFields = {
  name: TrimmedNonEmptyString,
  role: Schema.String,
  groupName: Schema.NullOr(TrimmedNonEmptyString),
  icon: TrimmedNonEmptyString,
  color: TrimmedNonEmptyString,
  isPrimary: Schema.Boolean,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  systemPromptMode: BotSystemPromptMode,
};

const legacyEmptyList = Schema.optionalKey(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.optionalKey(Schema.Never), {
    decode: SchemaGetter.omit(),
    encode: SchemaGetter.transformOptional(() => Option.some([])),
  }),
);

/** Sent as `[]` and never read. Delete both once the installed apps no longer require the fields. */
const legacyTools = { tools: legacyEmptyList };
const legacySkills = { skills: legacyEmptyList };

export const BotRecord = Schema.Struct({
  id: BotId,
  slug: BotSlug,
  ...BotEditableFields,
  ...legacyTools,
  ...legacySkills,
  muted: Schema.Boolean,
  threadId: ThreadId,
  folderPath: TrimmedNonEmptyString,
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRecord = typeof BotRecord.Type;

const BotTaskFields = {
  id: BotTaskId,
  requesterBotId: BotId,
  targetThreadId: ThreadId,
  brief: Schema.String,
  status: BotTaskStatus,
  result: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
};

/**
 * Work a Bot waits on. A peer Bot closes a `bot` task with `bot_done`; a supervised coding
 * thread can't speak, so its one `thread` task per Bot closes when the thread comes to rest and
 * reopens when the Bot sends it more work.
 */
export const BotTask = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("bot"),
    targetBotId: BotId,
    /** The task the requester was serving when it handed this one on. */
    parentTaskId: Schema.NullOr(BotTaskId),
    ...BotTaskFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread"),
    /** The linked environment the watched thread runs in; null when it runs here. */
    watchedEnvironmentId: OmittedWhenNull(EnvironmentId),
    ...BotTaskFields,
  }),
]);
export type BotTask = typeof BotTask.Type;

export const BotSkillPlugin = Schema.Struct({
  /** A Claude Code plugin folder that links only the Bot's skills. */
  path: TrimmedNonEmptyString,
  /** Named as Claude Code names them, `<plugin>:<skill>`. */
  skills: Schema.Array(ServerProviderSkill),
  /** Real folders the links lead into. Claude Code checks reads against the real path too. */
  readRoots: BotNames,
  /** Changes with any skill's text, which Claude Code reads only when its process starts. */
  textHash: Schema.Int,
});
export type BotSkillPlugin = typeof BotSkillPlugin.Type;

export const BotHarnessProfile = Schema.Struct({
  botId: BotId,
  slug: BotSlug,
  name: TrimmedNonEmptyString,
  systemPromptMode: BotSystemPromptMode,
  staticInstructions: Schema.String,
  dynamicContext: Schema.String,
  skillPlugin: Schema.optionalKey(BotSkillPlugin),
  additionalDirectories: BotNames,
  authSettings: Schema.optionalKey(
    Schema.Struct({
      apiKeyHelper: Schema.optionalKey(TrimmedNonEmptyString),
      anthropicBaseUrl: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});
export type BotHarnessProfile = typeof BotHarnessProfile.Type;

export const BotDocuments = Schema.Struct({
  soul: Schema.String,
  now: Schema.String,
  memory: Schema.String,
  /** Shared by every Bot: one text, whichever Bot's documents carry it. */
  team: Schema.String,
});
export type BotDocuments = typeof BotDocuments.Type;
export type BotDocumentName = keyof BotDocuments;

/** Each document's heading, and the most characters a write may leave in it. */
export const BOT_DOCUMENTS = {
  soul: { heading: "SOUL", charBudget: null },
  now: { heading: "NOW", charBudget: 2_048 },
  memory: { heading: "MEMORY", charBudget: 4_096 },
  team: { heading: "TEAM", charBudget: 2_048 },
} as const satisfies {
  readonly [Name in BotDocumentName]: {
    readonly heading: string;
    readonly charBudget: number | null;
  };
};

/** Counts code points, so "é" or an emoji is one character to the Bot and to its settings. */
export const botDocumentChars = (text: string) => [...text].length;

/** A write fits its budget, or shrinks a document already past it, such as one imported long. */
export const botDocumentFits = (name: BotDocumentName, saved: string, next: string) => {
  const budget = BOT_DOCUMENTS[name].charBudget;
  const chars = botDocumentChars(next);
  return budget === null || chars <= budget || chars < botDocumentChars(saved);
};

/** The notes a Bot keeps for itself, which a notes check may correct. */
export const BotNotes = Schema.Struct(Struct.pick(BotDocuments.fields, ["now", "memory"]));
export type BotNotes = typeof BotNotes.Type;

/** One correction a notes check made. An empty `old` added `new` as a line at the end. */
export const NoteEdit = Schema.Struct({
  note: Schema.Literals(["now", "memory"]),
  old: Schema.String,
  new: Schema.String,
  /** The passage of the Bot's chat or tasks that shows it. */
  proof: Schema.String,
  why: Schema.String,
});
export type NoteEdit = typeof NoteEdit.Type;

/** A check of a Bot's NOW and MEMORY with the edits it applied. `at` tells a Bot's checks apart. */
export const BotNoteReview = Schema.Struct({
  botId: BotId,
  at: IsoDateTime,
  edits: Schema.Array(NoteEdit),
  undoneAt: Schema.NullOr(IsoDateTime),
  /** False once a note it changed reads differently, since undo puts whole notes back. */
  canUndo: Schema.Boolean,
});
export type BotNoteReview = typeof BotNoteReview.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  code: Schema.Literals([
    "bot_not_found",
    "slug_conflict",
    "handoff_refused",
    "invalid_request",
    "capability_denied",
    "operation_failed",
  ]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const BotRosterEntry = Schema.Struct({
  bot: BotRecord,
  status: BotStatus,
  /** Server epoch seconds when the Bot entered its current avatar state. Older servers omit it. */
  since: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
  /** An idle Bot whose chat shows a reply or card that came after the last visit to it. */
  unread: Schema.optionalKey(Schema.Literal(true)),
});
export type BotRosterEntry = typeof BotRosterEntry.Type;

export const BotListInput = Schema.Struct({
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type BotListInput = typeof BotListInput.Type;

/** The task through which a Bot supervises a coding thread it messaged. */
export const BotCodingThreadLink = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  /** The linked environment the thread runs in; null when it runs beside the Bot. */
  environmentId: OmittedWhenNull(EnvironmentId),
  status: BotTaskStatus,
  createdAt: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type BotCodingThreadLink = typeof BotCodingThreadLink.Type;

export const BotListResult = Schema.Struct({
  bots: ForwardCompatibleArray(BotRosterEntry),
  /** The internal project that owns every Bot thread; null until the first Bot exists. */
  backingProjectId: Schema.NullOr(ProjectId),
  codingThreads: ForwardCompatibleArray(BotCodingThreadLink),
  /** Every group in use or added in the sidebar, in the sidebar's order. Older servers omit it. */
  groups: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});
export type BotListResult = typeof BotListResult.Type;

/** Only Bots with rules appear. */
export const BotIconRulesResult = Schema.Record(BotId, BotIconRules);
export type BotIconRulesResult = typeof BotIconRulesResult.Type;

export const BotGetInput = Schema.Struct({
  botId: BotId,
});
export type BotGetInput = typeof BotGetInput.Type;

export const BotDetailResult = Schema.Struct({
  ...BotRosterEntry.fields,
  documents: BotDocuments,
  /** Newest first. Older servers omit it. */
  noteReviews: Schema.Array(BotNoteReview).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type BotDetailResult = typeof BotDetailResult.Type;

export const BotDocumentsPatch = Schema.Struct({
  soul: Schema.optionalKey(Schema.String),
  now: Schema.optionalKey(Schema.String),
  memory: Schema.optionalKey(Schema.String),
  team: Schema.optionalKey(Schema.String),
});

/** A new Bot's own documents; the shared TEAM changes only through an update. */
export const BotOwnDocumentsPatch = Schema.Struct(Struct.omit(BotDocumentsPatch.fields, ["team"]));

const BotIconRulesInput = Schema.optionalKey(BotIconRules).annotate({
  description: `Avatar icons by state and time. Keys: ${BotAvatarState.literals.join(", ")}. Each step shows its icon (a shape, emoji or image) once the Bot has spent \`after\` minutes in that state. Replaces all rules; {} clears them.`,
});

export const BotCreateInput = Schema.Struct({
  ...Struct.mapOmit(BotEditableFields, ["name", "modelSelection"], Schema.optionalKey),
  slug: Schema.optionalKey(BotSlug).annotate({ description: "Default: derived from the name." }),
  iconRules: BotIconRulesInput,
  documents: Schema.optionalKey(BotOwnDocumentsPatch),
});
export type BotCreateInput = typeof BotCreateInput.Type;

/**
 * A design as `bot_create` resolved it: grants and mode set. Icon rules stay out, since the
 * design is stored in the proposing thread and an icon can be an upload.
 */
export const BotDesign = Schema.Struct({
  ...Struct.omit(BotCreateInput.fields, ["runtimeMode", "iconRules"]),
  runtimeMode: BotEditableFields.runtimeMode,
  ...legacyTools,
});
export type BotDesign = typeof BotDesign.Type;

export const BotUpdateInput = Schema.Struct({
  botId: BotId,
  slug: Schema.optionalKey(BotSlug).annotate({
    description:
      "Optional new slug. Renaming a Bot without passing slug derives one from the new name.",
  }),
  ...Struct.map(BotEditableFields, Schema.optionalKey),
  iconRules: BotIconRulesInput,
  muted: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
  documents: Schema.optionalKey(BotDocumentsPatch),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

/** Only a name the sidebar gives is capped; a group a Bot already names may be longer. */
const NewBotGroupName = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

/** A change the sidebar makes to the Bots' groups. Renaming or removing one covers every Bot in it. */
export const BotArrangeInput = Schema.Union([
  /** The Bot lands before `beforeBotId`, or last when that Bot is not in the group. */
  Schema.TaggedStruct("moveBot", {
    botId: BotId,
    groupName: Schema.NullOr(TrimmedNonEmptyString),
    beforeBotId: Schema.NullOr(BotId),
  }),
  /** The group lands before `beforeName`, or last when that group is not listed. */
  Schema.TaggedStruct("moveGroup", {
    name: TrimmedNonEmptyString,
    beforeName: Schema.NullOr(TrimmedNonEmptyString),
  }),
  Schema.TaggedStruct("addGroup", { name: NewBotGroupName }),
  Schema.TaggedStruct("renameGroup", { from: TrimmedNonEmptyString, to: NewBotGroupName }),
  Schema.TaggedStruct("removeGroup", { name: TrimmedNonEmptyString }),
]);
export type BotArrangeInput = typeof BotArrangeInput.Type;

export const BotDeleteInput = Schema.Struct({
  botId: BotId,
});
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotDeleteResult = Schema.Struct({
  botId: BotId,
});
export type BotDeleteResult = typeof BotDeleteResult.Type;

export const BotUndoNoteReviewInput = Schema.Struct(
  Struct.pick(BotNoteReview.fields, ["botId", "at"]),
);
export type BotUndoNoteReviewInput = typeof BotUndoNoteReviewInput.Type;

const BotDelivery = Schema.Struct({ botId: BotId, threadId: ThreadId, runId: RunId });

export const BotTaskInput = Schema.Struct({
  fromBotId: BotId,
  to: BotSlug,
  brief: TrimmedNonEmptyString,
  parentTaskId: Schema.optionalKey(BotTaskId),
  staleAfterMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: BOT_TASK_MAX_STALE_AFTER_MINUTES })),
  ).annotate({
    description: "Minutes before an unfinished task wakes both Bots. Default: 1440 (24 hours).",
  }),
});
export type BotTaskInput = typeof BotTaskInput.Type;

export type BotHoldTaskInput = Omit<BotTaskInput, "staleAfterMinutes">;

export const BotStartHeldTaskInput = Schema.Struct({
  ...Struct.pick(BotTaskInput.fields, ["fromBotId", "staleAfterMinutes"]),
  heldTaskId: BotTaskId,
  /** Replaces the brief the task was held with. */
  brief: Schema.optionalKey(BotTaskInput.fields.brief),
});
export type BotStartHeldTaskInput = typeof BotStartHeldTaskInput.Type;

export const BotTaskResult = Schema.Struct({
  task: BotTask,
  /** The Bot that received the brief, its thread, and the run that carries it. */
  delivery: BotDelivery,
});
export type BotTaskResult = typeof BotTaskResult.Type;

export const BotDoneInput = Schema.Struct({
  fromBotId: BotId,
  taskId: BotTaskId,
  result: TrimmedNonEmptyString.annotate({
    description: "Two or three sentences.",
  }),
  link: Schema.optionalKey(TrimmedNonEmptyString).annotate({
    description: "The PR or preview that holds the full result.",
  }),
  userFollowedHere: Schema.Boolean.annotate({
    description:
      "Did the user write about this task, or answer a card or approval about it, in this chat? If unsure, false.",
  }),
});
export type BotDoneInput = typeof BotDoneInput.Type;

export const BotDoneResult = Schema.Struct({ task: BotTask });
export type BotDoneResult = typeof BotDoneResult.Type;

export const BotMessageInput = Schema.Struct({
  fromBotId: BotId,
  to: BotSlug,
  message: TrimmedNonEmptyString,
  wake: Schema.optionalKey(Schema.Boolean),
});
export type BotMessageInput = typeof BotMessageInput.Type;

export const BotMessageResult = Schema.Struct({
  botId: BotId,
  threadId: ThreadId,
  delivery: Schema.Union([
    Schema.Struct({ when: Schema.Literal("now"), runId: RunId }),
    Schema.Struct({
      when: Schema.Literal("next_turn"),
      /** `too_deep`: a wake asked past the wake-depth limit, so it waits like a quiet message. */
      reason: Schema.Literals(["quiet", "too_deep"]),
    }),
  ]),
});
export type BotMessageResult = typeof BotMessageResult.Type;

/** Without a Bot, the peer tasks between every Bot. */
export const BotListTasksInput = Schema.Struct({
  botId: Schema.optionalKey(BotId),
});
export type BotListTasksInput = typeof BotListTasksInput.Type;

export const BotListTasksResult = Schema.Struct({
  /** Tasks the Bot requested or received, newest first. */
  tasks: ForwardCompatibleArray(BotTask),
});
export type BotListTasksResult = typeof BotListTasksResult.Type;

const BotDocumentDiffLine = Schema.Struct({
  type: Schema.Literals(["kept", "added", "removed"]),
  text: Schema.String,
});
/** The hunks that turn a saved document into the proposed one, each with a line of context. */
const BotDocumentDiff = Schema.Array(Schema.Array(BotDocumentDiffLine));

/**
 * A `bot_update` or `bot_skill` that T3 Code asks the user to approve. Clients draw it as the Bot's
 * card; the item's `prompt` says the same in text.
 */
export const ProviderApprovalBotChange = Schema.Struct({
  /** Enough of the Bot to draw it as the sidebar does. */
  bot: Schema.Struct({
    id: BotId,
    name: Schema.String,
    slug: Schema.String,
    role: Schema.String,
    icon: Schema.String,
    color: Schema.String,
  }),
  /**
   * Every grant the change moves, its value as "before → after". For a `skill`: its name, when it
   * is used and who it is for, so a client that predates skills still shows what it approves.
   */
  grants: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  soul: Schema.optional(BotDocumentDiff),
  /** The TEAM rules every Bot follows. */
  team: Schema.optional(BotDocumentDiff),
  /** The SKILL.md `bot_skill` saves. */
  skill: Schema.optional(BotDocumentDiff),
});
export type ProviderApprovalBotChange = typeof ProviderApprovalBotChange.Type;
